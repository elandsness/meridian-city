package com.meridian.entityengine.service;

import com.meridian.entityengine.config.EntityDefinition;
import com.meridian.entityengine.domain.EntityRecord;
import com.meridian.entityengine.repository.EntityRecordRepository;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Component;

import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ThreadLocalRandom;

/**
 * Pure decision logic: given an entity's current state, which (if any) declared
 * transition fires next. Deliberately the whole condition vocabulary the Tier-2
 * engine supports — no scripting, no arbitrary branching. Transitions are
 * evaluated in declared order for the record's current `from` state; the first
 * one whose condition passes wins (a direct data-driven mirror of every
 * hand-written scheduler's `switch (state) { case ... }` this replaces).
 *
 * <p>A transition declaring {@code exception: <name>} is a business exception: it is
 * only eligible while {@link BusinessExceptionRegistry} selects this flow instance for
 * that exception (any {@code when} on it must ALSO pass). Otherwise it is skipped
 * outright -- never treated as unconditional -- so with no failure active every flow
 * falls through to its success sibling.
 */
@Component
@RequiredArgsConstructor
public class TransitionEvaluator {

    private final BusinessExceptionRegistry exceptionRegistry;
    private final EntityRecordRepository repository;

    /** Scheduler-driven advancement only -- a userTriggerable transition is reachable
     * exclusively via {@link #findMatchingUserAction}, never picked up by the automatic
     * tick sweep (it would otherwise fire the instant its `from` state is entered, since
     * an unconditional userTriggerable transition has no other condition standing in the
     * way). */
    public EntityDefinition.TransitionDef findMatchingTransition(EntityRecord record, EntityDefinition def) {
        for (EntityDefinition.TransitionDef t : def.getTransitions()) {
            if (t.isUserTriggerable()) continue;
            if (!Objects.equals(t.getFrom(), record.getState())) continue;
            if (matches(t, record)) return t;
        }
        return null;
    }

    /** POST .../actions/{action}-driven advancement. Matches by declared order same as
     * the scheduler path -- this matters when one action name has multiple branches (e.g.
     * "checkout" with a payment-declined exception first, falling through to an
     * unconditional success second): the first transition whose condition currently
     * passes wins. */
    public EntityDefinition.TransitionDef findMatchingUserAction(EntityRecord record, EntityDefinition def, String action) {
        for (EntityDefinition.TransitionDef t : def.getTransitions()) {
            if (!t.isUserTriggerable()) continue;
            if (!Objects.equals(t.getFrom(), record.getState())) continue;
            if (!(Objects.equals(action, t.getTo()) || Objects.equals(action, t.getLabel()))) continue;
            if (matches(t, record)) return t;
        }
        return null;
    }

    private boolean matches(EntityDefinition.TransitionDef t, EntityRecord record) {
        String exception = t.getException();
        if (exception != null && !exception.isBlank()) {
            // Exception transitions are opt-in only: never eligible unless selected.
            return exceptionRegistry.shouldTake(exception, record.getId())
                    && conditionMatches(t.getWhen(), record);
        }
        return conditionMatches(t.getWhen(), record);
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
            // {link: "<refField>", field: "<fieldOnLinkedEntity>", equals: ...}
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
