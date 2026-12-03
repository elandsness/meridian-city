package com.meridian.workflow.messaging;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.stereotype.Service;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Publishes workflow lifecycle events to the shared entity-events topic
 * (KAFKA_TOPIC_ENTITY_EVENTS, provisioned by Helm from kafka.topics.entityEvents).
 * These carry no title/body, so notification-service treats them as lifecycle
 * signals only and creates no inbox message. Snake_case per API_CONVENTIONS.
 */
@Service
public class EventPublisher {
    private static final Logger log = LoggerFactory.getLogger(EventPublisher.class);
    private final KafkaTemplate<String, Object> kafkaTemplate;
    private final String topic;

    public EventPublisher(KafkaTemplate<String, Object> kafkaTemplate,
                          @Value("${KAFKA_TOPIC_ENTITY_EVENTS:entity.events}") String topic) {
        this.kafkaTemplate = kafkaTemplate;
        this.topic = topic;
    }

    public void publishEvent(String entityId, String entityType, String state) {
        publishEvent(entityId, null, entityType, state);
    }

    public void publishEvent(String entityId, String ownerId, String entityType, String state) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("event_type", entityType + "." + state);
        payload.put("entity_type", entityType);
        payload.put("entity_id", entityId);
        payload.put("state", state);
        payload.put("owner_id", ownerId);

        log.info("Publishing event: topic={} entityId={} eventType={} ownerId={}",
                topic, entityId, payload.get("event_type"), ownerId);
        kafkaTemplate.send(topic, entityId, payload);
    }
}
