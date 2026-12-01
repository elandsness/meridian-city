package com.meridian.entityengine.web;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.meridian.entityengine.config.EntityEngineProperties;
import com.meridian.entityengine.service.BusinessExceptionRegistry;
import com.meridian.entityengine.service.FaultAgent;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

/**
 * The PUT body demo-control-api sends must deserialize under the service's real
 * SNAKE_CASE ObjectMapper and fully REPLACE the active business exceptions.
 */
class FaultAgentControllerTest {

    private final ObjectMapper mapper = new ObjectMapper()
            .setPropertyNamingStrategy(PropertyNamingStrategies.SNAKE_CASE);

    private FaultAgent agent;
    private BusinessExceptionRegistry registry;
    private FaultAgentController controller;

    @BeforeEach
    void setUp() {
        agent = new FaultAgent();
        registry = new BusinessExceptionRegistry();
        EntityEngineProperties props = new EntityEngineProperties();
        props.setServiceRole("ops");
        controller = new FaultAgentController(agent, registry, props);
    }

    private FaultAgentController.FaultRequest parse(String json) throws Exception {
        return mapper.readValue(json, FaultAgentController.FaultRequest.class);
    }

    @Test
    void snakeCaseBody_deserializes_andActivatesNamedExceptions() throws Exception {
        controller.updateFaults(parse("""
            {"lease_seconds": 60, "faults": [
              {"id": "baggage:1:0", "failure_id": "baggage", "type": "business_exception", "rate": 0.2,
               "match": null, "params": {"exceptions": ["lost-bag", "flight-cancelled"]}},
              {"id": "baggage:0:0", "failure_id": "baggage", "type": "latency", "rate": 1.0,
               "match": {"route": "/api/v1/**"}, "params": {"delay_ms": 500}}
            ]}"""));

        assertEquals(0.2, registry.get("lost-bag").rate());
        assertEquals("baggage", registry.get("flight-cancelled").salt());
        assertNull(registry.get("other"));
        assertEquals(2, agent.getActiveFaults().size());
        assertEquals("baggage", agent.getActiveFaults().get("baggage:0:0").getFailureId());
    }

    @Test
    void wildcardBody_coversAllExceptions() throws Exception {
        controller.updateFaults(parse("""
            {"lease_seconds": 60, "faults": [
              {"id": "b:0:0", "failure_id": "business-exceptions", "type": "business_exception", "rate": 0.3,
               "params": {"exceptions": "*"}}]}"""));
        assertEquals(0.3, registry.get("anything").rate());
    }

    @Test
    void laterPut_withoutExceptions_turnsThemOff() throws Exception {
        controller.updateFaults(parse("""
            {"lease_seconds": 60, "faults": [
              {"id": "b:0:0", "failure_id": "b", "type": "business_exception", "rate": 1.0,
               "params": {"exceptions": ["lost-bag"]}}]}"""));
        controller.updateFaults(parse("{\"lease_seconds\": 60, \"faults\": []}"));
        assertNull(registry.get("lost-bag"));
        assertTrue(agent.getActiveFaults().isEmpty());
    }

    @Test
    void unsupportedTypeAndMissingNames_areRejectedNotApplied() throws Exception {
        var res = controller.updateFaults(parse("""
            {"lease_seconds": 60, "faults": [
              {"id": "x", "failure_id": "f", "type": "iot_anomaly", "rate": 1.0},
              {"id": "y", "failure_id": "f", "type": "business_exception", "rate": 1.0, "params": {}}]}"""));
        @SuppressWarnings("unchecked")
        Map<String, Object> body = (Map<String, Object>) res.getBody();
        assertEquals(List.of(), body.get("applied"));
        assertEquals(2, ((List<?>) body.get("rejected")).size());
        assertTrue(agent.getActiveFaults().isEmpty());
    }

    @Test
    void delete_clearsEverything_andServiceNameFollowsRole() throws Exception {
        controller.updateFaults(parse("""
            {"lease_seconds": 60, "faults": [
              {"id": "b", "failure_id": "b", "type": "business_exception", "rate": 1.0, "params": {"exceptions": "*"}}]}"""));
        controller.clear();
        assertNull(registry.get("lost-bag"));
        assertEquals("ops-entity-service", controller.serviceName());
    }
}
