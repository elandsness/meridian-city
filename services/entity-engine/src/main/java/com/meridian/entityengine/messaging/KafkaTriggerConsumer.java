package com.meridian.entityengine.messaging;

import com.meridian.entityengine.config.EntityConfigLoader;
import com.meridian.entityengine.service.EntityEngineService;
import jakarta.annotation.PreDestroy;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.kafka.config.ConcurrentKafkaListenerContainerFactory;
import org.springframework.kafka.listener.ConcurrentMessageListenerContainer;
import org.springframework.kafka.listener.MessageListener;
import org.springframework.stereotype.Component;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;

/**
 * Generic kafkaTrigger bridge: for each incoming Kafka message, finds every
 * owned entity type that declares a trigger for that topic, resolves the
 * field mapping from the message payload (same {from,value,map,default} spec
 * as callService body), and calls EntityEngineService.create().
 *
 * <p>Conditional on entity-engine.kafka-triggers-enabled=true -- only
 * ops-entity-service sets this; customer-entity-service never connects to Kafka.
 *
 * <p>The subscribed topics come entirely from the industry config: the union of
 * {@code entities.<type>.triggers.kafka[].topic} over the owned entity types
 * (Helm provisions the same set as KafkaTopics). No topic name lives in code;
 * an industry that declares no triggers starts no consumer at all.
 */
@Component
@ConditionalOnProperty("entity-engine.kafka-triggers-enabled")
@RequiredArgsConstructor
@Slf4j
public class KafkaTriggerConsumer {

    private final EntityConfigLoader configLoader;
    private final EntityEngineService service;
    private final ConcurrentKafkaListenerContainerFactory<String, Object> entityEngineKafkaListenerContainerFactory;

    private ConcurrentMessageListenerContainer<String, Object> container;

    @EventListener(ApplicationReadyEvent.class)
    public void start() {
        String[] topics = configLoader.getOwnedDefinitions().values().stream()
                .filter(def -> def.getTriggers() != null)
                .flatMap(def -> def.getTriggers().getKafka().stream())
                .map(t -> t.getTopic())
                .filter(Objects::nonNull)
                .distinct()
                .toArray(String[]::new);
        if (topics.length == 0) {
            log.info("kafkaTrigger: no entity type declares triggers.kafka -- consumer not started");
            return;
        }
        container = entityEngineKafkaListenerContainerFactory.createContainer(topics);
        container.setupMessageListener((MessageListener<String, Object>) rec -> routeMessage(rec.topic(), rec.value()));
        container.start();
        log.info("kafkaTrigger: consuming topics {}", (Object) topics);
    }

    @PreDestroy
    public void stop() {
        if (container != null) container.stop();
    }

    private void routeMessage(String topic, Object value) {
        @SuppressWarnings("unchecked")
        Map<String, Object> payload = value instanceof Map<?, ?> m
                ? (Map<String, Object>) m
                : Map.of();

        configLoader.getOwnedDefinitions().forEach((entityType, def) -> {
            if (def.getTriggers() == null) return;
            def.getTriggers().getKafka().stream()
                    .filter(t -> topic.equals(t.getTopic()))
                    .forEach(trigger -> {
                        Map<String, Object> fields = resolveFieldMapping(payload, trigger.getFieldMapping());
                        log.info("kafkaTrigger: topic={} → create {} with {} fields",
                                topic, entityType, fields.size());
                        service.create(entityType, fields);
                    });
        });
    }

    private Map<String, Object> resolveFieldMapping(Map<String, Object> payload, Map<String, Object> mapping) {
        Map<String, Object> result = new LinkedHashMap<>();
        if (mapping == null) return result;
        mapping.forEach((targetField, spec) -> result.put(targetField, resolveSpec(payload, spec)));
        return result;
    }

    private Object resolveSpec(Map<String, Object> source, Object spec) {
        if (!(spec instanceof Map<?, ?> rawSpec)) return spec; // plain literal
        @SuppressWarnings("unchecked")
        Map<String, Object> specMap = (Map<String, Object>) rawSpec;

        Object raw;
        if (specMap.containsKey("value")) {
            raw = specMap.get("value");
        } else if (specMap.containsKey("from")) {
            raw = source.get(String.valueOf(specMap.get("from")));
        } else {
            raw = null;
        }

        @SuppressWarnings("unchecked")
        Map<String, Object> valueMap = specMap.get("map") instanceof Map<?, ?> m
                ? (Map<String, Object>) m : null;
        if (valueMap != null && raw != null) {
            Object mapped = valueMap.get(String.valueOf(raw));
            return mapped != null ? mapped : specMap.getOrDefault("default", raw);
        }
        return raw != null ? raw : specMap.get("default");
    }
}
