package com.meridian.entityengine.service;

import com.meridian.entityengine.config.EntityDefinition;
import com.meridian.entityengine.domain.EntityRecord;
import com.meridian.entityengine.repository.EntityRecordRepository;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Component;

import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ThreadLocalRandom;
import java.util.zip.CRC32;

/**
 * Pure decision logic: given an entity's current state, which (if any) declared
 * transition fires next.
 */
@Component
@RequiredArgsConstructor
public class TransitionEvaluator {

    private final BusinessExceptionRegistry exceptionRegistry;
    private final EntityRecordRepository repository;

    public EntityDefinition.TransitionDef findMatchingTransition(EntityRecord record, EntityDefinition def) {
        for (EntityDefinition.TransitionDef t : def.getTransitions()) {
            if (t.isUserTriggerable()) continue;
            if (!Objects.equals(t.getFrom(), record.getState())) continue;
            
            if (t.getException() != null && shouldTakeException(record, t.getException())) {
                return t;
            }
            
            if (conditionMatches(t.getWhen(), record)) {
                return t;
            }
        }
        return null;
    }

    public EntityDefinition.TransitionDef findMatchingUserAction(EntityRecord record, EntityDefinition def, String action) {
        for (EntityDefinition.TransitionDef t : def.getTransitions()) {
            if (!t.isUserTriggerable()) continue;
            if (!Objects.equals(t.getFrom(), record.getState())) continue;
            if (!(Objects.equals(action, t.getTo()) || Objects.equals(action, t.getLabel()))) continue;
            
            if (t.getException() != null && shouldTakeException(record, t.getException())) {
                return t;
            }
            
            if (conditionMatches(t.getWhen(), record)) {
                return t;
            }
        }
        return null;
    }

    private boolean shouldTakeException(EntityRecord record, String exceptionName) {
        BusinessExceptionRegistry.ExceptionState state = exceptionRegistry.get(exceptionName);
        if (state == null) return false;
        
        // hash(entity_id + ":" + salt) / 2^32 < rate
        CRC32 crc = new CRC32();
        crc.update((record.getId() + ":" + state.salt()).getBytes());
        double hashValue = (double) crc.getValue() / Math.pow(2, 32);
        
        return hashValue < state.rate();
    }

    private boolean conditionMatches(Map<String, Object> when, EntityRecord record) {
        if (when == null || when.isEmpty()) {
            return true; // unconditional transition
        }
        if (when.containsKey("field")) {
            Object actual = record.getField(String.valueOf(when.get("field")));
            if (when.containsKey("equals")) {
                return Objects.equals(stringify(actual), stringify(when.get("equals")));
            }
            if (when.containsKey("notEquals")) {
                return !Objects.equals(stringify(actual), stringify(when.get("notEquals")));
            }
            return false;
        }
        if (when.containsKey("probability")) {
            return rollProbability(when.get("probability"));
        }
        if (when.containsKey("link")) {
            String refField = String.valueOf(when.get("link"));
            String linkedId = record.getLink(refField);
            if (linkedId == null) return false;

            EntityRecord linkedRecord = repository.findById(linkedId).orElse(null);
            if (linkedRecord == null) return false;

            String linkedField = String.valueOf(when.get("field"));
            Object actual = linkedRecord.getField(linkedField);

            if (when.containsKey("equals")) {
                return Objects.equals(stringify(actual), stringify(when.get("equals")));
            }
            if (when.containsKey("notEquals")) {
                return !Objects.equals(stringify(actual), stringify(when.get("notEquals")));
            }
            return false;
        }
        return true;
    }

    private boolean rollProbability(Object probability) {
        double p = numberOf(probability, 0.0);
        return ThreadLocalRandom.current().nextDouble() < p;
    }

    private static double numberOf(Object v, double fallback) {
        if (v instanceof Number n) return n.doubleValue();
        if (v instanceof String s) {
            try { return Double.parseDouble(s); } catch (NumberFormatException ignored) { }
        }
        return fallback;
    }

    private static String stringify(Object v) {
        return v == null ? null : String.valueOf(v);
    }
}
