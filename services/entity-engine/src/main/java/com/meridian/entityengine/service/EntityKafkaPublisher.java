package com.meridian.entityengine.service;

import com.meridian.entityengine.config.EntityConfigLoader;
import com.meridian.entityengine.config.EntityDefinition;
import com.meridian.entityengine.domain.EntityRecord;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.stereotype.Component;

import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Publishes entity lifecycle events to the single, industry-agnostic
 * entity-events topic (KAFKA_TOPIC_ENTITY_EVENTS, provisioned by Helm from
 * {@code kafka.topics.entityEvents}). notification-service turns each one into
 * an owner-facing inbox message.
 *
 * <p>Fully config-driven: an event is published when an entity enters (or is
 * created in) a state marked {@code notify: true} or carrying a
 * {@code notification: {title, body}} block in
 * {@code entities.<type>.states.<state>}. The inbox copy is rendered here from
 * that block, so no entity type, state name, or message text lives in code
 * here or in notification-service.
 *
 * <p>Wire contract (snake_case): event_type ("&lt;entity_type&gt;.&lt;state&gt;"),
 * entity_type, entity_id, industry_id, state, state_label, tone, display_name,
 * owner_id (may be null), title, body, data (the entity's fields).
 */
@Component
@Slf4j
public class EntityKafkaPublisher {

    private static final Pattern PLACEHOLDER = Pattern.compile("\\{([a-zA-Z0-9_]+)}");
    private static final String DEFAULT_TITLE = "{display_name}: {state_label}";
    private static final String DEFAULT_BODY = "{display_name} {id} is now {state_label}.";

    private final KafkaTemplate<String, Map<String, Object>> kafkaTemplate;
    private final EntityConfigLoader configLoader;
    private final String topic;

    public EntityKafkaPublisher(KafkaTemplate<String, Map<String, Object>> kafkaTemplate,
                                EntityConfigLoader configLoader,
                                @Value("${entity-engine.kafka.entity-events-topic:entity.events}") String topic) {
        this.kafkaTemplate = kafkaTemplate;
        this.configLoader = configLoader;
        this.topic = topic;
    }

    /** Called after every state transition, every create, and every generated issue. */
    public void publish(EntityRecord record) {
        try {
            EntityDefinition def = configLoader.allFor(record.getIndustryId()).get(record.getEntityType());
            EntityDefinition.StateDef stateDef = def != null ? def.getStates().get(record.getState()) : null;
            if (stateDef == null || !stateDef.notifies()) return;
            kafkaTemplate.send(topic, record.getId(), buildPayload(record, def, stateDef));
        } catch (Exception e) {
            // Non-fatal: Kafka publish failures must not roll back entity state.
            log.warn("Kafka publish failed for {}/{} state={}: {}",
                    record.getEntityType(), record.getId(), record.getState(), e.getMessage());
        }
    }

    Map<String, Object> buildPayload(EntityRecord record, EntityDefinition def, EntityDefinition.StateDef stateDef) {
        String entityType = record.getEntityType();
        String state = record.getState();
        String displayName = def.getDisplayName() != null ? def.getDisplayName() : entityType;
        String stateLabel = stateDef.getLabel() != null ? stateDef.getLabel() : state;
        Map<String, Object> data = record.getData() != null ? record.getData() : Map.of();

        Map<String, Object> vars = new HashMap<>(data);
        vars.put("id", record.getId());
        vars.put("entity_type", entityType);
        vars.put("state", state);
        vars.put("state_label", stateLabel);
        vars.put("display_name", displayName);

        EntityDefinition.NotificationDef n = stateDef.getNotification();
        String title = render(n != null && n.getTitle() != null ? n.getTitle() : DEFAULT_TITLE, vars);
        String body = render(n != null && n.getBody() != null ? n.getBody() : DEFAULT_BODY, vars);

        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("event_type", entityType + "." + state);
        payload.put("entity_type", entityType);
        payload.put("entity_id", record.getId());
        // FR-3.3: the event's industry travels with it, so consumers (e.g.
        // notification-service's metadata passthrough) can scope per industry.
        payload.put("industry_id", record.getIndustryId());
        payload.put("state", state);
        payload.put("state_label", stateLabel);
        payload.put("tone", stateDef.getTone());
        payload.put("display_name", displayName);
        payload.put("owner_id", ownerId(record, def));
        payload.put("title", title);
        payload.put("body", body);
        payload.put("data", data);
        return payload;
    }

    /** Replaces {name} placeholders from vars; unknown ones render empty. */
    static String render(String template, Map<String, Object> vars) {
        Matcher m = PLACEHOLDER.matcher(template);
        StringBuilder out = new StringBuilder();
        while (m.find()) {
            Object v = vars.get(m.group(1));
            m.appendReplacement(out, Matcher.quoteReplacement(v != null ? String.valueOf(v) : ""));
        }
        m.appendTail(out);
        return out.toString().replaceAll(" {2,}", " ").trim();
    }

    /**
     * The owner id: the declared generator.ownerField's value in `data` when
     * present, otherwise the record's built-in `owner_id` column (what
     * portal-created entities carry). Null for unowned (e.g. generated)
     * instances -- the event still goes out for ops feeds, and
     * notification-service just skips the per-owner inbox.
     */
    private Object ownerId(EntityRecord record, EntityDefinition def) {
        var gen = def.getGenerator();
        String field = gen != null ? gen.getOwnerField() : null;
        Object fromData = field != null ? record.getField(field) : null;
        if (fromData != null) return fromData;
        if (record.getOwnerId() != null) return record.getOwnerId();
        log.debug("entityType={} id={} has no owner (generator.ownerField={}) -- no inbox message",
                record.getEntityType(), record.getId(), field);
        return null;
    }
}
