package com.meridian.entityengine.service;

import com.meridian.entityengine.config.EntityConfigLoader;
import com.meridian.entityengine.config.EntityDefinition;
import com.meridian.entityengine.config.EntityEngineProperties;
import com.meridian.entityengine.domain.EntityRecord;
import com.meridian.entityengine.repository.EntityRecordRepository;
import com.meridian.industry.IndustryContext;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import com.meridian.faultagent.FaultContext;
import org.springframework.data.domain.PageRequest;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.time.OffsetDateTime;
import java.time.YearMonth;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ThreadLocalRandom;
import java.util.stream.Collectors;

/**
 * The one background tick every existing hand-written *LifecycleScheduler
 * collapses into: for each entity type this instance owns, top up its
 * population (generator) and advance every due entity (transition +
 * effects + business event). No entity-type-specific code -- entirely driven
 * by {@link EntityConfigLoader}'s parsed {@link EntityDefinition}s.
 */
@Component
@RequiredArgsConstructor
@Slf4j
public class TransitionScheduler {

    private static final String AMOUNT_FIELD = "amount_cents";
    private static final String ISSUED_AT_FIELD = "issued_at";
    private static final String DUE_AT_FIELD = "due_at";
    private static final String PAID_AT_FIELD = "paid_at";

    private final EntityConfigLoader configLoader;
    private final EntityEngineService service;
    private final EntityRecordRepository repository;
    private final EntityEngineProperties properties;
    private final EntityFactory entityFactory;
    private final EntityKafkaPublisher kafkaPublisher;

    /** entityType -> message of its generator's current failure; absent while healthy. */
    private final Map<String, String> generatorFailures = new java.util.concurrent.ConcurrentHashMap<>();

    /**
     * FR-6.3: the instance-wide budget on TOTAL live (non-terminal) generated
     * entities across all industries (demoConfig.maxActiveEntities, default
     * 1000). The per-type-per-industry gen.maxActive bounds each type within
     * one industry; this bounds the install as a whole. Recomputed once per
     * tick from the database -- spawns within a tick may overshoot by at most
     * the tick's spawn count; the next tick's count includes them.
     */
    @org.springframework.beans.factory.annotation.Value("${demo-config.max-active-entities:1000}")
    private int maxActiveEntities;
    private volatile long instanceActiveTotal;

    private static final int TICK_BATCH_SIZE = 200;
    private static final int BACKFILL_OWNER_BATCH = 300;
    private static final int BACKFILL_RECORD_BATCH = 2000;

    @Scheduled(fixedDelayString = "${entity-engine.scheduler-fixed-delay-ms:5000}")
    public void tick() {
        // FR-6.3: instance-wide budget snapshot for this tick's spawn decisions.
        instanceActiveTotal = computeInstanceActiveTotal();
        // FR-6.1/6.2: one loop per loaded industry, each pinned to that industry's context.
        // Every industry is visited every tick (round-robin fairness, FR-6.4): spawn
        // probability is per-type-per-tick, so none starves another under the cap.
        for (String industry : configLoader.loadedIndustries()) {
            IndustryContext.run(industry, this::tickIndustry);
        }
    }

    /** FR-6.3: total live (non-terminal) entities across every loaded industry. */
    private long computeInstanceActiveTotal() {
        long[] total = {0};
        for (String industry : configLoader.loadedIndustries()) {
            IndustryContext.run(industry, () -> {
                Map<String, EntityDefinition> owned = configLoader.getOwnedDefinitions();
                for (Map.Entry<String, EntityDefinition> entry : owned.entrySet()) {
                    try {
                        total[0] += repository.countByIndustryIdAndEntityTypeAndStateNotIn(
                                IndustryContext.currentOrConfigured(), entry.getKey(),
                                EntityEngineService.terminalStates(entry.getValue()));
                    } catch (RuntimeException ex) {
                        log.debug("FR-6.3 usage count failed for {}: {}", entry.getKey(), ex.getMessage());
                    }
                }
            });
        }
        return total[0];
    }

    private void tickIndustry() {
        Map<String, EntityDefinition> owned = configLoader.getOwnedDefinitions();
        if (owned.isEmpty()) return;

        for (Map.Entry<String, EntityDefinition> entry : owned.entrySet()) {
            EntityDefinition.GeneratorDef gen = entry.getValue().getGenerator();
            if (gen != null && "periodicHistoryBackfill".equals(gen.getStrategy())) continue;
            try {
                // One fault-agent unit of work per entity type, so DB faults scoped with
                // match.entity_type hit this type's background work (and rate is rolled once).
                FaultContext.runAs(entry.getKey(), () -> runGenerator(entry.getKey(), entry.getValue()));
                String previous = generatorFailures.remove(entry.getKey());
                if (previous != null) {
                    log.info("Generator recovered for entityType={} (was failing: {})", entry.getKey(), previous);
                }
            } catch (LinkTargetUnavailableException ex) {
                // Transient (nothing to link to yet); retried on the next tick anyway.
                reportGeneratorFailure(entry.getKey(), ex.getMessage(), false);
            } catch (RuntimeException ex) {
                reportGeneratorFailure(entry.getKey(), ex.getMessage(), true);
            }
        }

        Set<String> ownedTypes = owned.keySet();
        List<EntityRecord> due;
        try {
            String industry = IndustryContext.currentOrConfigured();
            due = FaultContext.runAs(null, () -> repository.findByIndustryIdAndEntityTypeInAndNextTransitionAtLessThanEqual(
                    industry, ownedTypes, OffsetDateTime.now(), PageRequest.of(0, TICK_BATCH_SIZE)));
        } catch (RuntimeException ex) {
            log.warn("Due-entity query failed: {}", ex.getMessage());
            return;
        }
        for (EntityRecord record : due) {
            try {
                // One unit of work per entity advanced (see FaultContext).
                FaultContext.runAs(record.getEntityType(), () -> service.advanceIfDue(record.getEntityType(), record));
            } catch (RuntimeException ex) {
                log.warn("Advance failed for id={}: {}", record.getId(), ex.getMessage());
            }
        }
    }

    /**
     * FR-5.6 OPTION A (upload seeding): idempotently create this industry's
     * baseline entities from the active config -- top up each simpleSteadyState
     * generator type to its configured maxActive. Count-based convergence means
     * re-seeding never duplicates (a no-op once the live count reaches
     * maxActive), and the FR-6.3 instance-wide cap is honoured exactly as the
     * tick loop honours it. Returns per-type spawned counts; empty when the
     * feed has not propagated the industry yet (the controller turns that into
     * a retryable 404).
     */
    public Map<String, Integer> seedBaseline(String industryId) {
        Map<String, Integer> seeded = new java.util.LinkedHashMap<>();
        IndustryContext.run(industryId, () -> {
            Map<String, EntityDefinition> defs = configLoader.allFor(industryId);
            for (Map.Entry<String, EntityDefinition> entry : defs.entrySet()) {
                EntityDefinition.GeneratorDef gen = entry.getValue().getGenerator();
                if (gen == null || !"simpleSteadyState".equals(gen.getStrategy())) continue;
                Integer maxActive = gen.getMaxActive();
                if (maxActive == null || maxActive <= 0) continue;
                // FR-6.3: instance-wide budget -- same check the tick loop makes.
                if (maxActiveEntities > 0 && computeInstanceActiveTotal() >= maxActiveEntities) continue;
                String entityType = entry.getKey();
                long active = repository.countByIndustryIdAndEntityTypeAndStateNotIn(
                        industryId, entityType, EntityEngineService.terminalStates(entry.getValue()));
                int toSeed = (int) Math.max(0L, maxActive - active);
                for (int i = 0; i < toSeed; i++) {
                    service.create(entityType, null);
                }
                seeded.put(entityType, toSeed);
            }
        });
        return seeded;
    }

    @Scheduled(fixedDelay = 300_000)
    public void backfillTick() {
        // Per-industry, same context pinning as tick().
        for (String industryId : configLoader.loadedIndustries()) {
            IndustryContext.run(industryId, this::backfillTickIndustry);
        }
    }

    private void backfillTickIndustry() {
        Map<String, EntityDefinition> owned = configLoader.getOwnedDefinitions();
        for (Map.Entry<String, EntityDefinition> entry : owned.entrySet()) {
            EntityDefinition.GeneratorDef gen = entry.getValue().getGenerator();
            if (gen == null || !"periodicHistoryBackfill".equals(gen.getStrategy())) continue;
            try {
                runPeriodicHistoryBackfill(entry.getKey(), entry.getValue(), gen);
            } catch (RuntimeException ex) {
                log.warn("Backfill failed for entityType={}: {}", entry.getKey(), ex.getMessage());
            }
        }
    }

    /**
     * A generator that keeps failing used to WARN on every tick (every 5s, per type) --
     * noise that buried the one line that mattered. Log when a failure starts or
     * changes, stay quiet while it repeats, and log once more on recovery (tick()).
     */
    private void reportGeneratorFailure(String entityType, String message, boolean error) {
        String msg = String.valueOf(message);
        String previous = generatorFailures.put(entityType, msg);
        if (msg.equals(previous)) {
            log.debug("Generator still failing for entityType={}: {}", entityType, msg);
        } else if (error) {
            log.warn("Generator failed for entityType={} (repeats suppressed until it changes or recovers): {}", entityType, msg);
        } else {
            log.info("Generator waiting for entityType={} (retrying every tick): {}", entityType, msg);
        }
    }

    private void runGenerator(String entityType, EntityDefinition def) {
        EntityDefinition.GeneratorDef gen = def.getGenerator();
        if (gen == null || gen.getStrategy() == null) return;
        switch (gen.getStrategy()) {
            case "simpleSteadyState" -> runSimpleSteadyState(entityType, def, gen);
            case "periodicHistoryBackfill" -> { /* handled by backfillTick() on a slower cadence */ }
            default -> log.warn("Unknown generator strategy \"{}\" for entityType={}", gen.getStrategy(), entityType);
        }
    }

    private void runSimpleSteadyState(String entityType, EntityDefinition def, EntityDefinition.GeneratorDef gen) {
        int maxActive = gen.getMaxActive() != null ? gen.getMaxActive() : 0;
        if (maxActive <= 0) return;

        // FR-6.3: instance-wide budget first -- no spawn when the install is
        // already at demoConfig.maxActiveEntities live entities.
        if (maxActiveEntities > 0 && instanceActiveTotal >= maxActiveEntities) return;

        long active = repository.countByIndustryIdAndEntityTypeAndStateNotIn(IndustryContext.currentOrConfigured(), entityType, EntityEngineService.terminalStates(def));
        if (active >= maxActive) return;

        // The scheduler ticks on one fixed global cadence, but each entity type
        // declares its own average spawn interval -- so rather than a per-type
        // timer (which @Scheduled can't express with a runtime-configured value),
        // each tick rolls a probability calibrated so spawns average out to one
        // per `intervalMs` (a Poisson-ish approximation, not exact spacing).
        long intervalMs = gen.getIntervalMs() != null ? gen.getIntervalMs() : properties.getSchedulerFixedDelayMs();
        double spawnProbabilityThisTick = Math.min(1.0, (double) properties.getSchedulerFixedDelayMs() / intervalMs);
        if (ThreadLocalRandom.current().nextDouble() < spawnProbabilityThisTick) {
            service.create(entityType, null);
        }
    }

    /**
     * Generalizes billing-service's two tax-bill generators (a one-time,
     * per-citizen quarter backfill at registration + an hourly current-quarter
     * issuance for every known citizen) into one strategy: every tick, every
     * `ownerEntityType` instance either gets a brand-new multi-quarter
     * backfill (if it has none of this entity type yet) or gets topped up with
     * exactly one new record for the current period (if it's missing one).
     * Requires the entity type to declare number fields named amount_cents,
     * issued_at, due_at, paid_at (a fixed convention for this strategy, the
     * same way computed.position requires specific waypoint state keys).
     */
    private void runPeriodicHistoryBackfill(String entityType, EntityDefinition def, EntityDefinition.GeneratorDef gen) {
        EntityDefinition.BackfillDef backfill = gen.getBackfill();
        EntityDefinition.AmountRangeDef amount = gen.getAmount();
        if (gen.getOwnerEntityType() == null || gen.getOwnerField() == null || backfill == null || amount == null) {
            log.warn("periodicHistoryBackfill generator for {} is missing ownerEntityType/ownerField/backfill/amount config -- skipping.", entityType);
            return;
        }
        String periodField = gen.getPeriodField() != null ? gen.getPeriodField() : "period";
        int dueDays = gen.getDueDays() != null ? gen.getDueDays() : 45;
        boolean monthly = "monthly".equalsIgnoreCase(gen.getPeriodFrequency());
        String currentPeriod = monthly ? monthPeriod(OffsetDateTime.now()) : quarterPeriod(OffsetDateTime.now());

        String industry = IndustryContext.currentOrConfigured();
        List<EntityRecord> owners = repository.findByIndustryIdAndEntityType(
                industry, gen.getOwnerEntityType(), PageRequest.of(0, BACKFILL_OWNER_BATCH));
        Map<String, List<EntityRecord>> existingByOwner = repository.findByIndustryIdAndEntityType(
                industry, entityType, PageRequest.of(0, BACKFILL_RECORD_BATCH)).stream()
                .collect(Collectors.groupingBy(r -> String.valueOf(r.getField(gen.getOwnerField()))));

        for (EntityRecord owner : owners) {
            List<EntityRecord> existing = existingByOwner.getOrDefault(owner.getId(), List.of());
            if (existing.isEmpty()) {
                backfillHistory(entityType, def, gen, owner, periodField, dueDays, amount, backfill, currentPeriod);
            } else {
                boolean hasCurrentPeriod = existing.stream().anyMatch(r -> currentPeriod.equals(r.getField(periodField)));
                if (!hasCurrentPeriod) {
                    issueOutstanding(entityType, def, gen, owner, periodField, dueDays, amount, currentPeriod);
                }
            }
        }
    }

    private void backfillHistory(String entityType, EntityDefinition def, EntityDefinition.GeneratorDef gen, EntityRecord owner,
                                  String periodField, int dueDays, EntityDefinition.AmountRangeDef amount,
                                  EntityDefinition.BackfillDef backfill, String currentPeriod) {
        boolean monthly = "monthly".equalsIgnoreCase(gen.getPeriodFrequency());
        int periods = backfill.getMinPeriods() + ThreadLocalRandom.current().nextInt(backfill.getMaxPeriods() - backfill.getMinPeriods() + 1);
        int outstandingCount = backfill.getOutstandingMin() + ThreadLocalRandom.current().nextInt(backfill.getOutstandingMax() - backfill.getOutstandingMin() + 1);
        String period = currentPeriod;
        for (int i = 0; i < periods; i++) {
            boolean outstanding = i < outstandingCount;
            if (outstanding) {
                issueOutstanding(entityType, def, gen, owner, periodField, dueDays, amount, period);
            } else {
                // Paid history is seeded silently, matching legacy behavior -- no business
                // event fires for it, only the outstanding bills (below) are "issued".
                seedPaidHistory(entityType, def, gen, owner, periodField, dueDays, amount, period);
            }
            period = monthly ? monthPeriodMinus(period, 1) : quarterPeriodMinus(period, 1);
        }
    }

    private void issueOutstanding(String entityType, EntityDefinition def, EntityDefinition.GeneratorDef gen, EntityRecord owner,
                                   String periodField, int dueDays, EntityDefinition.AmountRangeDef amount, String period) {
        boolean monthly = "monthly".equalsIgnoreCase(gen.getPeriodFrequency());
        OffsetDateTime issuedAt = monthly ? monthStart(period) : quarterStart(period);
        Map<String, Object> fields = baseFields(gen, owner, periodField, period, amount, issuedAt, dueDays);
        EntityRecord record = entityFactory.build(def, entityType, fields); // state = def.getInitial() (the "outstanding"-equivalent state)
        entityFactory.scheduleNext(record, def);
        repository.save(record);
        entityFactory.recordCreation(record, def);
        kafkaPublisher.publish(record);
    }

    private void seedPaidHistory(String entityType, EntityDefinition def, EntityDefinition.GeneratorDef gen, EntityRecord owner,
                                  String periodField, int dueDays, EntityDefinition.AmountRangeDef amount, String period) {
        boolean monthly = "monthly".equalsIgnoreCase(gen.getPeriodFrequency());
        OffsetDateTime issuedAt = monthly ? monthStart(period) : quarterStart(period);
        OffsetDateTime dueAt = issuedAt.plusDays(dueDays);
        OffsetDateTime paidAt = dueAt.minusDays(5);
        Map<String, Object> fields = baseFields(gen, owner, periodField, period, amount, issuedAt, dueDays);
        fields.put(PAID_AT_FIELD, paidAt.toString());

        EntityRecord record = entityFactory.build(def, entityType, fields);
        String paidState = def.getStates().entrySet().stream()
                .filter(e -> e.getValue().isTerminal() && !e.getValue().isError())
                .map(Map.Entry::getKey)
                .findFirst()
                .orElse(def.getInitial());
        record.setState(paidState);
        record.setNextTransitionAt(null);
        repository.save(record); // silent seed -- no recordCreation() call, matching legacy's un-eventful paid-history backfill
    }

    private Map<String, Object> baseFields(EntityDefinition.GeneratorDef gen, EntityRecord owner, String periodField, String period,
                                            EntityDefinition.AmountRangeDef amount, OffsetDateTime issuedAt, int dueDays) {
        long amountCents = amount.getMinCents() + Math.round(ThreadLocalRandom.current().nextDouble() * (amount.getMaxCents() - amount.getMinCents()));
        Map<String, Object> fields = new HashMap<>();
        fields.put(gen.getOwnerField(), owner.getId());
        fields.put(periodField, period);
        fields.put(AMOUNT_FIELD, amountCents);
        fields.put(ISSUED_AT_FIELD, issuedAt.toString());
        fields.put(DUE_AT_FIELD, issuedAt.plusDays(dueDays).toString());
        return fields;
    }

    static String quarterPeriod(OffsetDateTime t) {
        int quarter = (t.getMonthValue() - 1) / 3 + 1;
        return t.getYear() + "-Q" + quarter;
    }

    static String monthPeriod(OffsetDateTime t) {
        return String.format("%d-%02d", t.getYear(), t.getMonthValue());
    }

    static String monthPeriodMinus(String period, int monthsBack) {
        String[] parts = period.split("-");
        int year = Integer.parseInt(parts[0]);
        int month = Integer.parseInt(parts[1]);
        int index = (year * 12 + (month - 1)) - monthsBack;
        return String.format("%d-%02d", index / 12, index % 12 + 1);
    }

    static OffsetDateTime monthStart(String period) {
        String[] parts = period.split("-");
        int year = Integer.parseInt(parts[0]);
        int month = Integer.parseInt(parts[1]);
        return YearMonth.of(year, month).atDay(1).atStartOfDay().atOffset(OffsetDateTime.now().getOffset());
    }

    static String quarterPeriodMinus(String period, int quartersBack) {
        String[] parts = period.split("-Q");
        int year = Integer.parseInt(parts[0]);
        int quarter = Integer.parseInt(parts[1]);
        int index = (year * 4 + (quarter - 1)) - quartersBack;
        return (index / 4) + "-Q" + (index % 4 + 1);
    }

    static OffsetDateTime quarterStart(String period) {
        String[] parts = period.split("-Q");
        int year = Integer.parseInt(parts[0]);
        int quarter = Integer.parseInt(parts[1]);
        int startMonth = (quarter - 1) * 3 + 1;
        return YearMonth.of(year, startMonth).atDay(1).atStartOfDay().atOffset(OffsetDateTime.now().getOffset());
    }
}
