package com.meridian.entityengine.service;

import com.meridian.entityengine.config.EntityDefinition;
import com.meridian.entityengine.domain.EntityRecord;
import com.meridian.entityengine.repository.EntityRecordRepository;
import com.meridian.entityengine.service.BusinessExceptionRegistry;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.Mockito;

import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.mock;

/**
 * Unit tests for the core, novel logic this whole initiative depends on: given
 * an entity's state and fields, which declared transition (if any) fires next.
 * No Spring context / DB needed -- pure decision logic, tested directly against
 * shapes mirroring the probe/inspection synthetic entities in dev-entity-config.json.
 */
class TransitionEvaluatorTest {

    private TransitionEvaluator evaluator;
    private BusinessExceptionRegistry registry;
    private EntityRecordRepository repository;

    @BeforeEach
    void setUp() {
        registry = mock(BusinessExceptionRegistry.class);
        repository = mock(EntityRecordRepository.class);
        evaluator = new TransitionEvaluator(registry, repository);
    }

    private static EntityDefinition.TransitionDef transition(String from, String to, Map<String, Object> when) {
        EntityDefinition.TransitionDef t = new EntityDefinition.TransitionDef();
        t.setFrom(from);
        t.setTo(to);
        t.setWhen(when);
        return t;
    }

    private static EntityRecord recordIn(String state, Map<String, Object> fields) {
        EntityRecord r = new EntityRecord();
        r.setState(state);
        fields.forEach(r::setField);
        return r;
    }

    @Test
    void unconditionalTransitionAlwaysMatches() {
        EntityDefinition def = new EntityDefinition();
        def.setTransitions(List.of(transition("queued", "scanning", null)));

        EntityDefinition.TransitionDef result = evaluator.findMatchingTransition(recordIn("queued", Map.of()), def);

        assertNotNull(result);
        assertEquals("scanning", result.getTo());
    }

    @Test
    void fieldEqualsBranch_takesTheMatchingBranch_optionalStepShape() {
        // Mirrors inspection: assigned -> detail_check (thorough=true) | assigned -> approved (thorough=false).
        EntityDefinition def = new EntityDefinition();
        def.setTransitions(List.of(
                transition("assigned", "detail_check", Map.of("field", "thorough", "equals", true)),
                transition("assigned", "approved", Map.of("field", "thorough", "equals", false))
        ));

        EntityDefinition.TransitionDef thorough = evaluator.findMatchingTransition(
                recordIn("assigned", Map.of("thorough", true)), def);
        EntityDefinition.TransitionDef notThorough = evaluator.findMatchingTransition(
                recordIn("assigned", Map.of("thorough", false)), def);

        assertEquals("detail_check", thorough.getTo());
        assertEquals("approved", notThorough.getTo());
    }

    @Test
    void firstDeclaredMatchWins_whenMultipleConditionsCouldApply() {
        EntityDefinition def = new EntityDefinition();
        def.setTransitions(List.of(
                transition("scanning", "fault_detected", Map.of("probability", 1.0)),
                transition("scanning", "validating", null)
        ));

        // probability=1.0 always rolls true, so the FIRST declared transition should win
        // even though the second (unconditional) one would also match.
        EntityDefinition.TransitionDef result = evaluator.findMatchingTransition(recordIn("scanning", Map.of()), def);

        assertEquals("fault_detected", result.getTo());
    }

    private static EntityDefinition.TransitionDef exception(String from, String to, String name) {
        EntityDefinition.TransitionDef t = transition(from, to, null);
        t.setException(name);
        return t;
    }

    private static EntityRecord recordWithId(String id, String state) {
        EntityRecord r = recordIn(state, Map.of());
        r.setId(id);
        return r;
    }

    private static EntityDefinition exceptionThenSuccess() {
        EntityDefinition def = new EntityDefinition();
        def.setTransitions(List.of(
                exception("at_carousel", "bag_lost", "lost-bag"),
                transition("at_carousel", "bag_claimed", null)
        ));
        return def;
    }

    private void useRealRegistry(BusinessExceptionRegistry real) {
        registry = real;
        evaluator = new TransitionEvaluator(real, repository);
    }

    @Test
    void exceptionTransition_isNeverTaken_whenNoFailureIsActive() {
        // Regression: an exception transition has no `when`, so it must NOT be treated as
        // unconditional -- with nothing active every flow takes the success sibling (0%).
        useRealRegistry(new BusinessExceptionRegistry());
        EntityDefinition def = exceptionThenSuccess();

        for (int i = 0; i < 10_000; i++) {
            EntityDefinition.TransitionDef result = evaluator.findMatchingTransition(recordWithId("LUG-" + i, "at_carousel"), def);
            assertEquals("bag_claimed", result.getTo());
        }
    }

    @Test
    void exceptionTransition_selectsRoughlyRatePercentOfFlows() {
        BusinessExceptionRegistry real = new BusinessExceptionRegistry();
        real.replaceAll(Map.of("lost-bag", new BusinessExceptionRegistry.ExceptionState(0.3, "baggage-outage", "f1")), 60);
        useRealRegistry(real);
        EntityDefinition def = exceptionThenSuccess();

        int lost = 0;
        int n = 10_000;
        for (int i = 0; i < n; i++) {
            if ("bag_lost".equals(evaluator.findMatchingTransition(recordWithId("LUG-" + i, "at_carousel"), def).getTo())) lost++;
        }
        double share = (double) lost / n;
        assertTrue(share > 0.27 && share < 0.33, "expected ~30% exceptions, got " + share);
    }

    @Test
    void exceptionSelection_isDeterministicPerFlowInstance() {
        BusinessExceptionRegistry real = new BusinessExceptionRegistry();
        real.replaceAll(Map.of("lost-bag", new BusinessExceptionRegistry.ExceptionState(0.5, "salt-a", "f1")), 60);
        useRealRegistry(real);
        EntityDefinition def = exceptionThenSuccess();

        for (int i = 0; i < 500; i++) {
            String first = evaluator.findMatchingTransition(recordWithId("LUG-" + i, "at_carousel"), def).getTo();
            for (int k = 0; k < 5; k++) {
                assertEquals(first, evaluator.findMatchingTransition(recordWithId("LUG-" + i, "at_carousel"), def).getTo());
            }
        }
    }

    @Test
    void wildcardException_appliesToEveryNamedException() {
        BusinessExceptionRegistry real = new BusinessExceptionRegistry();
        real.replaceAll(Map.of(BusinessExceptionRegistry.WILDCARD, new BusinessExceptionRegistry.ExceptionState(1.0, "s", "f1")), 60);
        useRealRegistry(real);

        assertEquals("bag_lost", evaluator.findMatchingTransition(recordWithId("LUG-1", "at_carousel"), exceptionThenSuccess()).getTo());
    }

    @Test
    void replacingTheSet_switchesPreviousExceptionsOff() {
        BusinessExceptionRegistry real = new BusinessExceptionRegistry();
        real.replaceAll(Map.of("lost-bag", new BusinessExceptionRegistry.ExceptionState(1.0, "s", "f1")), 60);
        useRealRegistry(real);
        EntityDefinition def = exceptionThenSuccess();
        assertEquals("bag_lost", evaluator.findMatchingTransition(recordWithId("LUG-1", "at_carousel"), def).getTo());

        real.replaceAll(Map.of(), 60);
        assertEquals("bag_claimed", evaluator.findMatchingTransition(recordWithId("LUG-1", "at_carousel"), def).getTo());
    }

    @Test
    void expiredLease_switchesExceptionsOff() {
        BusinessExceptionRegistry real = new BusinessExceptionRegistry();
        real.replaceAll(Map.of("lost-bag", new BusinessExceptionRegistry.ExceptionState(1.0, "s", "f1")), 0);
        useRealRegistry(real);

        assertEquals("bag_claimed", evaluator.findMatchingTransition(recordWithId("LUG-1", "at_carousel"), exceptionThenSuccess()).getTo());
    }

    @Test
    void exceptionWithWhenCondition_requiresBothToPass() {
        BusinessExceptionRegistry real = new BusinessExceptionRegistry();
        real.replaceAll(Map.of("declined", new BusinessExceptionRegistry.ExceptionState(1.0, "s", "f1")), 60);
        useRealRegistry(real);
        EntityDefinition.TransitionDef ex = exception("pending", "declined", "declined");
        ex.setWhen(Map.of("field", "method", "equals", "card"));
        EntityDefinition def = new EntityDefinition();
        def.setTransitions(List.of(ex, transition("pending", "paid", null)));

        EntityRecord card = recordIn("pending", Map.of("method", "card"));
        card.setId("C-1");
        EntityRecord cash = recordIn("pending", Map.of("method", "cash"));
        cash.setId("C-2");

        assertEquals("declined", evaluator.findMatchingTransition(card, def).getTo());
        assertEquals("paid", evaluator.findMatchingTransition(cash, def).getTo());
    }

    @Test
    void userTriggerableException_followsTheSameRules() {
        BusinessExceptionRegistry real = new BusinessExceptionRegistry();
        useRealRegistry(real);
        EntityDefinition.TransitionDef declined = exception("cart_open", "payment_declined", "checkout-payment-declined");
        declined.setUserTriggerable(true);
        declined.setLabel("checkout");
        EntityDefinition.TransitionDef ok = transition("cart_open", "paid", null);
        ok.setUserTriggerable(true);
        ok.setLabel("checkout");
        EntityDefinition def = new EntityDefinition();
        def.setTransitions(List.of(declined, ok));

        EntityRecord cart = recordWithId("CART-1", "cart_open");
        assertEquals("paid", evaluator.findMatchingUserAction(cart, def, "checkout").getTo());

        real.replaceAll(Map.of("checkout-payment-declined", new BusinessExceptionRegistry.ExceptionState(1.0, "s", "f1")), 60);
        assertEquals("payment_declined", evaluator.findMatchingUserAction(cart, def, "checkout").getTo());
    }

    @Test
    void noMatchingTransitionFromCurrentState_returnsNull() {
        EntityDefinition def = new EntityDefinition();
        def.setTransitions(List.of(transition("queued", "scanning", null)));

        EntityDefinition.TransitionDef result = evaluator.findMatchingTransition(recordIn("complete", Map.of()), def);

        assertNull(result);
    }

    @Test
    void unresolvedLinkCondition_defensivelyNeverMatches() {
        EntityDefinition def = new EntityDefinition();
        def.setTransitions(List.of(transition("assigned", "approved", Map.of("link", "probe_id", "field", "zone", "equals", "north"))));

        EntityDefinition.TransitionDef result = evaluator.findMatchingTransition(recordIn("assigned", Map.of()), def);

        assertNull(result); // not yet implemented -- must not throw, must not silently match
    }
}
