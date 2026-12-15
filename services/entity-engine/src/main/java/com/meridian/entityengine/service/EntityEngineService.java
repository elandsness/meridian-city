package com.meridian.entityengine.service;

import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Sort;
import com.meridian.entityengine.config.EntityConfigLoader;
import com.meridian.entityengine.config.EntityDefinition;
import com.meridian.entityengine.domain.EntityEventRecord;
import com.meridian.entityengine.domain.EntityRecord;
import com.meridian.entityengine.repository.EntityEventRecordRepository;
import com.meridian.industry.IndustryContext;
import com.meridian.entityengine.repository.EntityRecordRepository;
import jakarta.persistence.criteria.Expression;
import jakarta.persistence.criteria.Predicate;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.data.jpa.domain.Specification;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.NoSuchElementException;
import java.util.HashSet;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ThreadLocalRandom;
import java.util.stream.Collectors;

/**
 * The generic entity engine's core: create, read, and drive entities of any
 * type purely from its {@link EntityDefinition}. No entity-type-specific code
 * lives here or anywhere else in this service -- that is the whole point.
 */
@Service
@RequiredArgsConstructor
@Slf4j
public class EntityEngineService {

    private final EntityRecordRepository repository;
    private final EntityEventRecordRepository eventRepository;
    private final EntityConfigLoader configLoader;
    private final TransitionEvaluator transitionEvaluator;
    private final EffectExecutor effectExecutor;
    private final EntityEventLogger eventLogger;
    private final EntityKafkaPublisher kafkaPublisher;
    private final EntityFactory entityFactory;

    public List<EntityRecord> list(String entityType, String stateFilter, Map<String, String> fieldFilters, int page, int size) {
        configLoader.require(entityType);
        // Most-recent-first: callers hit this unfiltered/unpaged (page=0, default
        // size=100), so once an entity type outlives one page of continuous
        // generation, ascending order would permanently return only its oldest
        // (by now terminal) rows and bury every currently-active instance past
        // page 0 -- e.g. frontends/public-portal's flight board/map, which filter
        // out terminal states client-side and end up rendering nothing despite a
        // non-empty table.
        var pageRequest = PageRequest.of(page, size, Sort.by("createdAt").descending());
        String industry = IndustryContext.currentOrConfigured();
        if (fieldFilters == null || fieldFilters.isEmpty()) {
            return stateFilter == null
                    ? repository.findByIndustryIdAndEntityType(industry, entityType, pageRequest)
                    : repository.findByIndustryIdAndEntityTypeAndState(industry, entityType, stateFilter, pageRequest);
        }
        // Field filters run in SQL, BEFORE paging. They used to be applied in memory to
        // the newest page only, so a filtered lookup (e.g. a customer's "my journey",
        // ?owner_id=...) silently came back empty once `size` newer instances of the
        // type existed.
        return repository.findAll(filteredSpec(IndustryContext.currentOrConfigured(), entityType, stateFilter, fieldFilters), pageRequest).getContent();
    }

    /** entity_type [AND state] AND each field filter; `owner_id` is the built-in column,
     * anything else is a top-level key in the `data` JSONB, compared as text (the same
     * String.valueOf comparison the in-memory filter used). */
    private static Specification<EntityRecord> filteredSpec(String industry, String entityType, String stateFilter,
                                                            Map<String, String> fieldFilters) {
        return (root, query, cb) -> {
            List<Predicate> predicates = new ArrayList<>();
            predicates.add(cb.equal(root.get("industryId"), industry));
            predicates.add(cb.equal(root.get("entityType"), entityType));
            if (stateFilter != null) predicates.add(cb.equal(root.get("state"), stateFilter));
            for (Map.Entry<String, String> e : fieldFilters.entrySet()) {
                if ("owner_id".equals(e.getKey())) {
                    predicates.add(cb.equal(root.get("ownerId"), e.getValue()));
                } else {
                    Expression<String> value = cb.function("jsonb_extract_path_text", String.class,
                            root.get("data"), cb.literal(e.getKey()));
                    predicates.add(cb.equal(value, e.getValue()));
                }
            }
            return cb.and(predicates.toArray(new Predicate[0]));
        };
    }

    /**
     * Public "track by reference" lookup: exactly one instance whose `id` or `field`
     * equals `value` (case-insensitive, trimmed), the newest if several match. Only
     * `id` or a field declared `unique: true` may be used, so the lookup can't be
     * turned into a filter that pages through other customers' instances (e.g. by
     * `customer_id`). Blank value / non-unique field -> 400, no match -> 404.
     */
    public EntityRecord lookup(String entityType, String field, String value) {
        EntityDefinition def = configLoader.require(entityType);
        String key = (field == null || field.isBlank()) ? "id" : field.trim();
        String needle = value == null ? "" : value.trim();
        if (needle.isEmpty()) {
            throw new IllegalArgumentException("value is required");
        }
        if (!"id".equals(key)) {
            EntityDefinition.FieldDef fieldDef = def.getFields().get(key);
            if (fieldDef == null || !fieldDef.isUnique() || "ref".equals(fieldDef.getType())) {
                throw new IllegalArgumentException(
                        entityType + " can only be looked up by id or a unique field, not " + key);
            }
        }
        String lowered = needle.toLowerCase(java.util.Locale.ROOT);
        String industry = IndustryContext.currentOrConfigured();
        Specification<EntityRecord> spec = (root, query, cb) -> {
            Expression<String> column = "id".equals(key)
                    ? root.get("id")
                    : cb.function("jsonb_extract_path_text", String.class, root.get("data"), cb.literal(key));
            return cb.and(cb.equal(root.get("industryId"), industry),
                    cb.equal(root.get("entityType"), entityType),
                    cb.equal(cb.lower(column), lowered));
        };
        var firstNewest = PageRequest.of(0, 1, Sort.by("createdAt").descending());
        return repository.findAll(spec, firstNewest).getContent().stream().findFirst()
                .orElseThrow(() -> new NoSuchElementException(
                        (def.getDisplayName() != null ? def.getDisplayName() : entityType) + " " + needle + " not found"));
    }

    public EntityRecord get(String entityType, String id) {
        return repository.findByIdAndIndustryIdAndEntityType(id, IndustryContext.currentOrConfigured(), entityType)
                .orElseThrow(() -> new NoSuchElementException(entityType + " " + id + " not found"));
    }

    /** User-triggered action, e.g. POST /api/v1/entities/{type}/{id}/actions/{action}. */
    @Transactional
    public EntityRecord runAction(String entityType, String id, String action) {
        EntityDefinition def = configLoader.require(entityType);
        EntityRecord record = get(entityType, id);
        EntityDefinition.TransitionDef transition = transitionEvaluator.findMatchingUserAction(record, def, action);
        if (transition == null) {
            throw new IllegalStateException(
                    "No user-triggerable action \"" + action + "\" from state \"" + record.getState() + "\"");
        }
        return applyTransition(record, def, transition);
    }

    /** Creates one new instance in its `initial` state, applying field generation and linkOnCreate. */
    @Transactional
    public EntityRecord create(String entityType, Map<String, Object> fieldOverrides) {
        EntityDefinition def = configLoader.require(entityType);
        EntityRecord record = entityFactory.build(def, entityType, fieldOverrides, usedValuesForUniqueFields(entityType, def));
        applyLinkOnCreate(record, def);
        entityFactory.scheduleNext(record, def);
        repository.save(record);
        entityFactory.recordCreation(record, def);
        // A notify state can be the initial one (e.g. "submitted"); without this,
        // only transitions published and that notification never went out.
        kafkaPublisher.publish(record);
        return record;
    }

    /**
     * For fields marked `unique`, the set of values already taken by other
     * still-active instances of this entity type, so the generator doesn't hand
     * out e.g. the same flight_number to two flights in the air at once.
     */
    private Map<String, Set<Object>> usedValuesForUniqueFields(String entityType, EntityDefinition def) {
        List<String> uniqueFields = def.getFields().entrySet().stream()
                .filter(e -> e.getValue().isUnique())
                .map(Map.Entry::getKey)
                .toList();
        if (uniqueFields.isEmpty()) return Map.of();
        Map<String, Set<Object>> usedValues = new HashMap<>();
        uniqueFields.forEach(f -> usedValues.put(f, new HashSet<>()));
        int page = 0;
        List<EntityRecord> batch;
        do {
            batch = repository.findByIndustryIdAndEntityTypeAndStateNotIn(IndustryContext.currentOrConfigured(), entityType, terminalStates(def), PageRequest.of(page++, 500));
            for (EntityRecord r : batch) {
                for (String f : uniqueFields) {
                    Object val = r.getField(f);
                    if (val != null) usedValues.get(f).add(val);
                }
            }
        } while (batch.size() == 500);
        return usedValues;
    }

    /**
     * Client-submitted create, e.g. POST /api/v1/entities/{type} (a citizen
     * registering, a service request being submitted, a cart item being added)
     * -- unlike generator/spawnLinked creates, a missing required field here is
     * the caller's mistake, not a config-authoring gap, so it's rejected with a
     * 400 rather than silently filled in.
     */
    @Transactional
    public EntityRecord createFromClient(String entityType, Map<String, Object> fields) {
        EntityDefinition def = configLoader.require(entityType);
        List<String> missing = def.getFields().entrySet().stream()
                .filter(e -> e.getValue().isRequired())
                .filter(e -> fields == null || fields.get(e.getKey()) == null)
                .map(Map.Entry::getKey)
                .toList();
        if (!missing.isEmpty()) {
            throw new IllegalArgumentException(entityType + " missing required field(s): " + missing);
        }
        return create(entityType, fields);
    }

    /** Evaluates and, if a transition matches, applies it. Called by TransitionScheduler for due entities. */
    @Transactional
    public void advanceIfDue(String entityType, EntityRecord record) {
        EntityDefinition def = configLoader.require(entityType);
        // FR-6.6: replacing an industry config can retire states that live
        // entities still sit in. End those entities here instead of re-saving
        // them every tick forever (the transition==null path below would loop).
        if (record.getState() != null && !def.getStates().containsKey(record.getState())) {
            endOrphanedState(entityType, record, def);
            return;
        }
        EntityDefinition.TransitionDef transition = transitionEvaluator.findMatchingTransition(record, def);
        if (transition == null) {
            // No declared transition's condition currently passes; re-check on the
            // next tick rather than spinning forever (e.g., a probability roll that
            // hasn't hit yet).
            record.setNextTransitionAt(OffsetDateTime.now().plusSeconds(1));
            repository.save(record);
            return;
        }
        applyTransition(record, def, transition);
    }

    /**
     * FR-6.6: the entity's current state no longer exists in the (replaced)
     * config -- move it to a terminal state so it stops being due, publish the
     * end, and log once. If the def declares no terminal state at all, just
     * clear next_transition_at (the due query then never picks it up again).
     */
    private void endOrphanedState(String entityType, EntityRecord record, EntityDefinition def) {
        String fromState = record.getState();
        String terminal = def.getStates().entrySet().stream()
                .filter(e -> e.getValue().isTerminal() && !e.getValue().isError())
                .map(Map.Entry::getKey)
                .findFirst()
                .orElse(null);
        if (terminal != null) {
            record.setState(terminal);
        }
        record.setStateEnteredAt(OffsetDateTime.now());
        record.setNextTransitionAt(null);
        repository.save(record);
        if (terminal != null) {
            eventRepository.save(EntityEventRecord.of(record, fromState, terminal));
            kafkaPublisher.publish(record);
        }
        log.warn("Entity {} type={} ended: state \"{}\" no longer exists in the current config (FR-6.6)",
                record.getId(), entityType, fromState);
    }

    private EntityRecord applyTransition(EntityRecord record, EntityDefinition def, EntityDefinition.TransitionDef transition) {
        String fromState = record.getState();
        record.setState(transition.getTo());
        record.setStateEnteredAt(OffsetDateTime.now());
        entityFactory.scheduleNext(record, def);

        if (!transition.getEffects().isEmpty()) {
            effectExecutor.apply(record, transition.getEffects());
        }

        repository.save(record);
        eventRepository.save(EntityEventRecord.of(record, fromState, transition.getTo()));
        eventLogger.transitioned(record, fromState, transition, def);
        kafkaPublisher.publish(record);
        return record;
    }

    private void applyLinkOnCreate(EntityRecord record, EntityDefinition def) {
        def.getLinkOnCreate().forEach((refField, linkDef) -> {
            if (record.getLink(refField) != null) return; // already set by an explicit client-supplied ref field
            Map<String, Object> query = linkDef.getQuery();
            if (query == null) return;
            String targetEntityType = String.valueOf(query.get("entity"));
            Map<String, Object> filter = castMap(query.get("filter"));
            // No explicit stateNotIn -> link only to a target still in flight (e.g. a bag
            // to a passenger who hasn't departed), i.e. exclude its terminal states.
            Collection<String> excludeStates = filter != null && filter.containsKey("stateNotIn")
                    ? castStringList(filter.get("stateNotIn"))
                    : terminalStates(configLoader.require(targetEntityType));

            // Never bind an empty list to `NOT IN :states`: Postgres matches nothing,
            // so a required link would always throw and every create would 500.
            String industry = IndustryContext.currentOrConfigured();
            Optional<EntityRecord> pickedOpt = excludeStates.isEmpty()
                    ? repository.findRandomByIndustryIdAndEntityType(industry, targetEntityType)
                    : repository.findRandomByIndustryIdAndEntityTypeAndStateNotIn(industry, targetEntityType, excludeStates);
            if (pickedOpt.isEmpty()) {
                if (linkDef.isRequired()) {
                    throw new LinkTargetUnavailableException(record.getEntityType(), refField, targetEntityType);
                }
                return;
            }
            EntityRecord picked = pickedOpt.get();
            record.setLink(refField, picked.getId());
        });
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> castMap(Object o) {
        return o instanceof Map<?, ?> m ? (Map<String, Object>) m : null;
    }

    @SuppressWarnings("unchecked")
    private static List<String> castStringList(Object o) {
        return o instanceof List<?> l ? (List<String>) l : List.of();
    }

    /** Terminal states for the "active count" a generator's maxActive caps against. */
    public static Set<String> terminalStates(EntityDefinition def) {
        return def.getStates().entrySet().stream()
                .filter(e -> e.getValue().isTerminal())
                .map(Map.Entry::getKey)
                .collect(java.util.stream.Collectors.toSet());
    }
}
