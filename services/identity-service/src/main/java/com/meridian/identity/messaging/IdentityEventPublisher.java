package com.meridian.identity.messaging;

import com.meridian.identity.domain.Identity;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.stereotype.Component;

import java.util.Map;

/**
 * Publishes identity lifecycle events to the identity-events topic
 * (KAFKA_TOPIC_IDENTITY_EVENTS, Helm: kafka.topics.identityEvents). Downstream
 * services consume identity.registered (e.g. transaction-service seeds bill history).
 */
@Component
public class IdentityEventPublisher {

    private static final Logger log = LoggerFactory.getLogger(IdentityEventPublisher.class);
    private final KafkaTemplate<String, Object> kafkaTemplate;
    private final String topic;

    public IdentityEventPublisher(KafkaTemplate<String, Object> kafkaTemplate,
                                  @Value("${KAFKA_TOPIC_IDENTITY_EVENTS:identity.events}") String topic) {
        this.kafkaTemplate = kafkaTemplate;
        this.topic = topic;
    }

    public void publishIdentityRegistered(Identity identity) {
        Map<String, Object> event = Map.of(
                "eventType", "identity.registered",
                "identityId", identity.getId(),
                "email", identity.getEmail() != null ? identity.getEmail() : "",
                "zoneId", identity.getZoneId() != null ? identity.getZoneId() : ""
        );
        kafkaTemplate.send(topic, identity.getId(), event)
                .whenComplete((result, ex) -> {
                    if (ex != null) {
                        log.warn("Failed to publish identity.registered for identityId={}: {}",
                                identity.getId(), ex.getMessage());
                    } else {
                        log.debug("Published identity.registered for identityId={} to topic={}",
                                identity.getId(), topic);
                    }
                });
    }
}
