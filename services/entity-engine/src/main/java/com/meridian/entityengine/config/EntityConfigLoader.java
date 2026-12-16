package com.meridian.entityengine.config;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.meridian.industry.IndustryConfigFeed;
import com.meridian.industry.IndustryContext;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.io.Resource;
import org.springframework.core.io.ResourceLoader;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.io.InputStream;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;

/**
 * Per-industry entity definitions (FR-4.3/FR-5.3): the runtime source is demo-control's
 * industry feed, polled every 10 s; each loaded industry contributes its own
 * entityType -> {@link EntityDefinition} map. The mounted entity-config.json seeds the
 * install-time industry at boot and stays the last-known-good baseline (FR-4.6) when the
 * feed is unreachable.
 *
 * <p>The legacy single-map getters ({@link #getOwnedDefinitions()}, {@link #getAllDefinitions()},
 * {@link #require(String)}) resolve through the request/scheduler industry context, so every
 * caller keeps working unchanged while becoming industry-scoped; {@link #allFor(String)} and
 * {@link #ownedFor(String)} resolve an explicit industry (e.g. a Kafka record's own).
 */
@Component
@RequiredArgsConstructor
@Slf4j
public class EntityConfigLoader {

    private final ResourceLoader resourceLoader;
    private final EntityEngineProperties properties;
    private final ObjectMapper configMapper = new ObjectMapper();

    /** The install-time industry (industry.id yml <- INDUSTRY_ID env): seeds the file config. */
    @Value("${industry.id:}")
    private String installIndustryId;

    /** industry -> every definition, unfiltered by role. Atomic swap on feed version change. */
    private volatile Map<String, Map<String, EntityDefinition>> allByIndustry = Map.of();
    /** industry -> the definitions this instance owns (service-role filtered). */
    private volatile Map<String, Map<String, EntityDefinition>> ownedByIndustry = Map.of();
    private volatile long feedVersion = -1;
    private IndustryConfigFeed feed;

    @PostConstruct
    void load() {
        Map<String, EntityDefinition> fileDefs = loadFileConfig();
        String industry = installIndustryId == null ? "" : installIndustryId.trim();
        if (!fileDefs.isEmpty() && !industry.isEmpty()) {
            // FR-4.6: boot with the install-time config even before demo-control answers.
            allByIndustry = Map.of(industry, Collections.unmodifiableMap(fileDefs));
            ownedByIndustry = Map.of(industry, Collections.unmodifiableMap(roleFilter(fileDefs)));
            log.info("entity config seeded from {} for industry '{}' ({} types)",
                    properties.getConfigPath(), industry, fileDefs.size());
        } else if (!fileDefs.isEmpty()) {
            log.warn("entity config file loaded but industry.id is unset -- definitions unreachable until the feed answers");
        }
        String url = properties.getDemoControlUrl();
        if (url != null && !url.isBlank()) {
            feed = new IndustryConfigFeed(
                    IndustryConfigFeed.httpFetcher(url.replaceAll("/+$", "") + "/internal/industries", configMapper));
            feed.start();
            log.info("industry config feed polling {}/internal/industries every 10 s", url);
        } else {
            log.warn("entity-engine.demo-control-url unset -- file-config-only mode (single industry)");
        }
    }

    @PreDestroy
    void closeFeed() {
        if (feed != null) {
            feed.close();
        }
    }

    /** The mounted entity-config.json = .Values.industry.entities, same shape as a feed row's config.entities. */
    private Map<String, EntityDefinition> loadFileConfig() {
        Resource resource = resourceLoader.getResource(properties.getConfigPath());
        if (!resource.exists()) {
            log.warn("Entity config not found at {} -- this instance starts feed-only.", properties.getConfigPath());
            return Map.of();
        }
        try (InputStream in = resource.getInputStream()) {
            Map<String, EntityDefinition> parsed = configMapper.readValue(in,
                    configMapper.getTypeFactory().constructMapType(LinkedHashMap.class, String.class, EntityDefinition.class));
            validateDefinitions(parsed);
            return parsed;
        } catch (IOException e) {
            throw new IllegalStateException("Failed to parse entity config at " + properties.getConfigPath(), e);
        }
    }

    /**
     * Mirror the feed into the industry maps whenever its version changed (FR-4.4: one
     * immutable snapshot per tick). Removal-state rows are skipped, so a removed industry
     * stops generating within one poll (FR-4.5/FR-6.6). A per-industry parse/validation
     * failure keeps that industry's previous definitions instead of taking the service down.
     */
    @Scheduled(fixedDelay = 10_000)
    void syncFromFeed() {
        if (feed == null) {
            return;
        }
        IndustryConfigFeed.Snapshot snap = feed.snapshot();
        if (snap.version() == feedVersion) {
            return;
        }
        feedVersion = snap.version();
        if (snap.version() <= 0 && snap.industries().isEmpty()) {
            return; // demo-control has no configs yet (or is unreachable): keep the seed
        }
        Map<String, Map<String, EntityDefinition>> all = new LinkedHashMap<>();
        Map<String, Map<String, EntityDefinition>> owned = new LinkedHashMap<>();
        for (IndustryConfigFeed.Entry entry : snap.industries().values()) {
            if (isRemovalState(entry.status())) {
                continue;
            }
            try {
                Map<String, EntityDefinition> defs = parseEntities(entry.config());
                validateDefinitions(defs);
                all.put(entry.industryId(), Collections.unmodifiableMap(defs));
                owned.put(entry.industryId(), Collections.unmodifiableMap(roleFilter(defs)));
            } catch (RuntimeException ex) {
                log.error("industry '{}' config rejected from the feed (previous definitions kept): {}",
                        entry.industryId(), String.valueOf(ex.getMessage()));
                Map<String, EntityDefinition> previous = allByIndustry.get(entry.industryId());
                if (previous != null) {
                    all.put(entry.industryId(), previous);
                    owned.put(entry.industryId(), ownedByIndustry.getOrDefault(entry.industryId(), Map.of()));
                }
            }
        }
        allByIndustry = Collections.unmodifiableMap(all);
        ownedByIndustry = Collections.unmodifiableMap(owned);
        log.info("entity config feed synced: version {} -- industries {}", snap.version(), owned.keySet());
    }

    private static boolean isRemovalState(String status) {
        return "removing".equals(status) || "removal_failed".equals(status);
    }

    /** A feed row's config is the validator-normalised industry block: entities live at cfg.entities. */
    private Map<String, EntityDefinition> parseEntities(String configJson) {
        if (configJson == null || configJson.isBlank()) {
            return new LinkedHashMap<>();
        }
        try {
            JsonNode root = configMapper.readTree(configJson);
            JsonNode entities = root.path("entities");
            if (entities.isMissingNode() || entities.isNull()) {
                return new LinkedHashMap<>();
            }
            return configMapper.convertValue(entities,
                    configMapper.getTypeFactory().constructMapType(LinkedHashMap.class, String.class, EntityDefinition.class));
        } catch ( com.fasterxml.jackson.core.JsonProcessingException e) {
            throw new IllegalStateException("feed config is not valid JSON: " + e.getMessage(), e);
        }
    }

    /** The service-role filter: blank role owns everything, else match the entity's domain. */
    private Map<String, EntityDefinition> roleFilter(Map<String, EntityDefinition> defs) {
        String role = properties.getServiceRole();
        if (role == null || role.isBlank()) {
            return defs;
        }
        return defs.entrySet().stream()
                .filter(e -> role.equalsIgnoreCase(e.getValue().getDomain()))
                .collect(Collectors.toMap(Map.Entry::getKey, Map.Entry::getValue,
                        (v1, v2) -> v1, LinkedHashMap::new));
    }

    // ---- context-resolving accessors (the industry comes from request context / configured default) ----

    public Map<String, EntityDefinition> getAllDefinitions() {
        String industry = IndustryContext.currentOrConfigured();
        return industry == null ? Map.of() : allByIndustry.getOrDefault(industry, Map.of());
    }

    public Map<String, EntityDefinition> getOwnedDefinitions() {
        String industry = IndustryContext.currentOrConfigured();
        return industry == null ? Map.of() : ownedByIndustry.getOrDefault(industry, Map.of());
    }

    /** The industries this instance currently has definitions for (scheduler loop order). */
    public Set<String> loadedIndustries() {
        return ownedByIndustry.keySet();
    }

    // ---- explicit-industry accessors (a record's own industry wins over the request context) ----

    public Map<String, EntityDefinition> allFor(String industryId) {
        return allByIndustry.getOrDefault(industryId, Map.of());
    }

    public Map<String, EntityDefinition> ownedFor(String industryId) {
        return ownedByIndustry.getOrDefault(industryId, Map.of());
    }

    public EntityDefinition require(String entityType) {
        EntityDefinition def = getAllDefinitions().get(entityType);
        if (def == null) {
            throw new IllegalArgumentException("Unknown entity type: " + entityType);
        }
        return def;
    }

    /**
     * Startup checks for business exceptions:
     * <ul>
     *   <li>Legacy {@code when.faultGate} (removed from the DSL) is migrated in memory with a WARN so an
     *       un-migrated overlay can't silently keep a non-zero baseline: a gate guarding an
     *       {@code isError} state becomes {@code exception: <gate>} (0% until a failure targets it);
     *       any other gate (a happy-path "lever") keeps only its plain {@code probability}.</li>
     *   <li>An {@code exception} transition must target an {@code isError: true} state -- fail fast.</li>
     * </ul>
     */
    private void validateDefinitions(Map<String, EntityDefinition> defs) {
        validateLinkOnCreate(defs);
        for (Map.Entry<String, EntityDefinition> entry : defs.entrySet()) {
            String entityType = entry.getKey();
            EntityDefinition def = entry.getValue();
            if (def == null || def.getTransitions() == null) continue;
            Map<String, EntityDefinition.StateDef> states = def.getStates() == null ? Map.of() : def.getStates();

            for (EntityDefinition.TransitionDef t : def.getTransitions()) {
                EntityDefinition.StateDef target = states.get(t.getTo());
                boolean targetIsError = target != null && target.isError();

                if (t.getWhen() != null && t.getWhen().containsKey("faultGate")) {
                    Map<String, Object> when = new LinkedHashMap<>(t.getWhen());
                    String gate = String.valueOf(when.remove("faultGate"));
                    if (targetIsError && (t.getException() == null || t.getException().isBlank())) {
                        when.remove("probability");
                        t.setException(gate);
                        log.warn("entity [{}] transition {} -> {}: 'when.faultGate: {}' is deprecated -- treated as 'exception: {}' (0% unless a failure targets it). Migrate the config.",
                                entityType, t.getFrom(), t.getTo(), gate, gate);
                    } else {
                        log.warn("entity [{}] transition {} -> {}: 'when.faultGate: {}' is deprecated and ignored (target is not isError) -- only its plain probability is kept. Migrate the config.",
                                entityType, t.getFrom(), t.getTo(), gate);
                    }
                    t.setWhen(when.isEmpty() ? null : when);
                }

                if (t.getException() != null && !t.getException().isBlank() && !targetIsError) {
                    throw new IllegalStateException(String.format(
                            "Config Error: entity [%s] transition %s -> %s declares exception '%s' but target state is not isError:true",
                            entityType, t.getFrom(), t.getTo(), t.getException()));
                }
            }
        }
    }

    /**
     * Fail fast on a {@code linkOnCreate} that can never resolve: a missing
     * {@code query.entity}, a target that isn't a configured entity type, or a
     * {@code filter.stateNotIn} that isn't a list of state names.
     */
    private void validateLinkOnCreate(Map<String, EntityDefinition> defs) {
        for (Map.Entry<String, EntityDefinition> entry : defs.entrySet()) {
            String entityType = entry.getKey();
            EntityDefinition def = entry.getValue();
            if (def == null || def.getLinkOnCreate() == null) continue;

            def.getLinkOnCreate().forEach((refField, link) -> {
                Object target = link == null || link.getQuery() == null ? null : link.getQuery().get("entity");
                if (target == null || String.valueOf(target).isBlank()) {
                    throw new IllegalStateException(String.format(
                            "Config Error: entity [%s] linkOnCreate.%s has no query.entity", entityType, refField));
                }
                EntityDefinition targetDef = defs.get(String.valueOf(target));
                if (targetDef == null) {
                    throw new IllegalStateException(String.format(
                            "Config Error: entity [%s] linkOnCreate.%s targets unknown entity type '%s' (configured: %s)",
                            entityType, refField, target, defs.keySet()));
                }
                Object filter = link.getQuery().get("filter");
                Object stateNotIn = filter instanceof Map<?, ?> f ? f.get("stateNotIn") : null;
                if (stateNotIn == null) return; // engine default: exclude the target's terminal states
                if (!(stateNotIn instanceof java.util.List<?> states)) {
                    throw new IllegalStateException(String.format(
                            "Config Error: entity [%s] linkOnCreate.%s filter.stateNotIn must be a list of states",
                            entityType, refField));
                }
                Set<String> known = targetDef.getStates() == null ? Set.of() : targetDef.getStates().keySet();
                for (Object s : states) {
                    if (!known.contains(String.valueOf(s))) {
                        log.warn("entity [{}] linkOnCreate.{} filter.stateNotIn lists '{}', which is not a state of '{}' -- it has no effect",
                                entityType, refField, s, target);
                    }
                }
            });
        }
    }
}
