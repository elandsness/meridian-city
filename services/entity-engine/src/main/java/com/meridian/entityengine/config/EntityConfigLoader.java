package com.meridian.entityengine.config;

import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import lombok.Getter;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.core.io.Resource;
import org.springframework.core.io.ResourceLoader;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.io.InputStream;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;

/**
 * Loads the entity-config JSON once at startup and filters it down to the 
 * entity types this instance owns based on its assigned service role.
 */
@Component
@RequiredArgsConstructor
@Slf4j
public class EntityConfigLoader {

    private final ResourceLoader resourceLoader;
    private final EntityEngineProperties properties;
    private final ObjectMapper configMapper = new ObjectMapper();

    @Getter
    private Map<String, EntityDefinition> allDefinitions = Map.of();

    @Getter
    private Map<String, EntityDefinition> ownedDefinitions = Map.of();

    @PostConstruct
    void load() {
        Resource resource = resourceLoader.getResource(properties.getConfigPath());
        if (!resource.exists()) {
            log.warn("Entity config not found at {} — this instance owns no entity types.", properties.getConfigPath());
            return;
        }
        try (InputStream in = resource.getInputStream()) {
            Map<String, EntityDefinition> parsed = configMapper.readValue(in,
                    configMapper.getTypeFactory().constructMapType(LinkedHashMap.class, String.class, EntityDefinition.class));
            allDefinitions = parsed;
        } catch (IOException e) {
            throw new IllegalStateException("Failed to parse entity config at " + properties.getConfigPath(), e);
        }

        validateDefinitions();

        String role = properties.getServiceRole();
        if (role == null || role.isBlank()) {
            log.info("No service role defined for this instance — owning ALL entity types.");
            ownedDefinitions = allDefinitions;
        } else {
            ownedDefinitions = allDefinitions.entrySet().stream()
                    .filter(e -> role.equalsIgnoreCase(e.getValue().getDomain()))
                    .collect(Collectors.toMap(
                            Map.Entry::getKey, 
                            Map.Entry::getValue, 
                            (v1, v2) -> v1, 
                            LinkedHashMap::new));
            log.info("Service role '{}' detected. Loaded {}/{} entity types.", 
                    role, ownedDefinitions.size(), allDefinitions.size());
        }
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
    private void validateDefinitions() {
        validateLinkOnCreate();
        for (Map.Entry<String, EntityDefinition> entry : allDefinitions.entrySet()) {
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
     * Fail fast on a {@code linkOnCreate} that can never resolve: a missing {@code query.entity},
     * a target that isn't a configured entity type (e.g. nulled out by an industry overlay), or a
     * {@code filter.stateNotIn} that isn't a list of state names. Left unchecked, each of these
     * surfaces only at runtime as every create of that type failing -- an empty flow on the
     * Command Center with nothing in the config pointing at why.
     */
    private void validateLinkOnCreate() {
        for (Map.Entry<String, EntityDefinition> entry : allDefinitions.entrySet()) {
            String entityType = entry.getKey();
            EntityDefinition def = entry.getValue();
            if (def == null || def.getLinkOnCreate() == null) continue;

            def.getLinkOnCreate().forEach((refField, link) -> {
                Object target = link == null || link.getQuery() == null ? null : link.getQuery().get("entity");
                if (target == null || String.valueOf(target).isBlank()) {
                    throw new IllegalStateException(String.format(
                            "Config Error: entity [%s] linkOnCreate.%s has no query.entity", entityType, refField));
                }
                EntityDefinition targetDef = allDefinitions.get(String.valueOf(target));
                if (targetDef == null) {
                    throw new IllegalStateException(String.format(
                            "Config Error: entity [%s] linkOnCreate.%s targets unknown entity type '%s' (configured: %s)",
                            entityType, refField, target, allDefinitions.keySet()));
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

    public EntityDefinition require(String entityType) {
        EntityDefinition def = allDefinitions.get(entityType);
        if (def == null) {
            throw new IllegalArgumentException("Unknown entity type: " + entityType);
        }
        return def;
    }
}
