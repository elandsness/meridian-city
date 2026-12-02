package com.meridian.entityengine.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.meridian.faultagent.FaultAgentController;
import com.meridian.faultagent.FaultRegistry;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

/**
 * The PUT body demo-control-api sends, through the uniform agent's registry, must
 * activate (and fully REPLACE) entity-engine's business exceptions.
 */
class BusinessExceptionHandlerTest {

    private final ObjectMapper mapper = new ObjectMapper()
            .setPropertyNamingStrategy(PropertyNamingStrategies.SNAKE_CASE);

    private BusinessExceptionRegistry exceptions;
    private FaultRegistry agent;

    @BeforeEach
    void setUp() {
        exceptions = new BusinessExceptionRegistry();
        agent = new FaultRegistry("ops-entity-service");
        agent.addHandler(new BusinessExceptionHandler(exceptions));
    }

    private FaultRegistry.ApplyResult put(String json) throws Exception {
        FaultAgentController.FaultRequest req = mapper.readValue(json, FaultAgentController.FaultRequest.class);
        return agent.replace(req.getLeaseSeconds(), req.getFaults());
    }

    @Test
    void namedExceptions_activateAtTheSpecRate_saltedByFailureId() throws Exception {
        put("""
            {"lease_seconds": 60, "faults": [
              {"id": "baggage:1:0", "failure_id": "baggage", "type": "business_exception", "rate": 0.2,
               "match": null, "params": {"exceptions": ["lost-bag", "flight-cancelled"]}},
              {"id": "baggage:0:0", "failure_id": "baggage", "type": "latency", "rate": 1.0,
               "match": {"route": "/api/v1/**"}, "params": {"delay_ms": 500}}
            ]}""");
        assertEquals(0.2, exceptions.get("lost-bag").rate());
        assertEquals("baggage", exceptions.get("flight-cancelled").salt());
        assertNull(exceptions.get("other"));
        assertEquals(2, agent.active().size());
        assertTrue(agent.capabilities().contains("business_exception"));
    }

    @Test
    void wildcard_coversAllExceptions() throws Exception {
        put("""
            {"lease_seconds": 60, "faults": [
              {"id": "b:0:0", "failure_id": "business-exceptions", "type": "business_exception", "rate": 0.3,
               "params": {"exceptions": "*"}}]}""");
        assertEquals(0.3, exceptions.get("anything").rate());
    }

    @Test
    void laterPut_withoutExceptions_turnsThemOff() throws Exception {
        put("""
            {"lease_seconds": 60, "faults": [
              {"id": "b:0:0", "failure_id": "b", "type": "business_exception", "rate": 1.0,
               "params": {"exceptions": ["lost-bag"]}}]}""");
        put("{\"lease_seconds\": 60, \"faults\": []}");
        assertNull(exceptions.get("lost-bag"));
        assertTrue(agent.active().isEmpty());
    }

    @Test
    void missingNames_areRejectedNotApplied() throws Exception {
        FaultRegistry.ApplyResult res = put("""
            {"lease_seconds": 60, "faults": [
              {"id": "y", "failure_id": "f", "type": "business_exception", "rate": 1.0, "params": {}}]}""");
        assertEquals(List.of(), res.applied());
        assertEquals("y", res.rejected().get(0).get("id"));
        assertNull(exceptions.get("lost-bag"));
    }

    @Test
    void clear_switchesEverythingOff() throws Exception {
        put("""
            {"lease_seconds": 60, "faults": [
              {"id": "b", "failure_id": "b", "type": "business_exception", "rate": 1.0, "params": {"exceptions": "*"}}]}""");
        agent.clear();
        assertNull(exceptions.get("lost-bag"));
        assertEquals(Map.of(), exceptions.snapshot());
    }
}
