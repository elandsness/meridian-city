package com.meridian.entityengine.web;

import com.fasterxml.jackson.annotation.JsonProperty;
import com.meridian.entityengine.config.EntityEngineProperties;
import com.meridian.entityengine.service.BusinessExceptionRegistry;
import com.meridian.entityengine.service.FaultAgent;
import lombok.Data;
import lombok.RequiredArgsConstructor;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.util.*;

/**
 * Uniform fault-agent API (same contract on every service): {@code PUT} replaces the whole
 * desired fault set under a lease, {@code GET} reports capabilities + live faults,
 * {@code DELETE} clears everything. Cluster-internal only -- not routed by api-gateway.
 */
@RestController
@RequestMapping("/admin/faults")
@RequiredArgsConstructor
public class FaultAgentController {

    static final int DEFAULT_LEASE_SECONDS = 60;

    private final FaultAgent faultAgent;
    private final BusinessExceptionRegistry exceptionRegistry;
    private final EntityEngineProperties properties;

    /** customer-entity-service / ops-entity-service share this image; report the deployed name. */
    String serviceName() {
        String role = properties.getServiceRole();
        if (role == null || role.isBlank()) return "entity-engine";
        return role.toLowerCase(Locale.ROOT) + "-entity-service";
    }

    @GetMapping
    public ResponseEntity<?> getStatus() {
        Map<String, Object> response = new LinkedHashMap<>();
        response.put("service", serviceName());
        response.put("capabilities", faultAgent.getCapabilities());
        response.put("lease_expires_at", faultAgent.isLeaseActive() ? faultAgent.getLeaseExpiresAt().toString() : null);
        response.put("faults", faultAgent.isLeaseActive() ? faultAgent.getActiveFaults().values() : List.of());
        response.put("business_exceptions", exceptionRegistry.snapshot());
        return ResponseEntity.ok(response);
    }

    @PutMapping
    public ResponseEntity<?> updateFaults(@RequestBody FaultRequest request) {
        int lease = request.getLeaseSeconds() != null && request.getLeaseSeconds() > 0
                ? request.getLeaseSeconds() : DEFAULT_LEASE_SECONDS;
        List<FaultAgent.Fault> faults = request.getFaults() == null ? List.of() : request.getFaults();

        List<String> applied = new ArrayList<>();
        List<Map<String, String>> rejected = new ArrayList<>();
        List<FaultAgent.Fault> accepted = new ArrayList<>();
        Map<String, BusinessExceptionRegistry.ExceptionState> exceptions = new HashMap<>();

        for (FaultAgent.Fault f : faults) {
            String id = String.valueOf(f.getId());
            if (f.getType() == null || !faultAgent.getCapabilities().contains(f.getType())) {
                rejected.add(Map.of("id", id, "reason", "Unsupported fault type: " + f.getType()));
                continue;
            }
            if ("business_exception".equals(f.getType())) {
                List<String> names = exceptionNames(f.getParams());
                if (names.isEmpty()) {
                    rejected.add(Map.of("id", id, "reason", "business_exception requires params.exceptions (list of names or \"*\")"));
                    continue;
                }
                Object saltParam = f.getParams().get("salt");
                String salt = saltParam != null ? String.valueOf(saltParam)
                        : (f.getFailureId() != null ? f.getFailureId() : id);
                for (String name : names) {
                    exceptions.put(name, new BusinessExceptionRegistry.ExceptionState(f.getRate(), salt, id));
                }
            }
            accepted.add(f);
            applied.add(id);
        }

        // Full replacement: anything absent from this payload is switched off.
        faultAgent.updateFaults(lease, accepted);
        exceptionRegistry.replaceAll(exceptions, lease);

        Map<String, Object> response = new LinkedHashMap<>();
        response.put("applied", applied);
        response.put("rejected", rejected);
        return ResponseEntity.ok(response);
    }

    @DeleteMapping
    public ResponseEntity<?> clear() {
        faultAgent.clearFaults();
        exceptionRegistry.clear();
        return ResponseEntity.ok(Map.of("status", "cleared"));
    }

    /** {@code params.exceptions}: list of names, a single name, or "*". Legacy singular {@code exception} tolerated. */
    static List<String> exceptionNames(Map<String, Object> params) {
        if (params == null) return List.of();
        Object raw = params.containsKey("exceptions") ? params.get("exceptions") : params.get("exception");
        List<String> names = new ArrayList<>();
        if (raw instanceof Collection<?> c) {
            for (Object o : c) if (o != null && !String.valueOf(o).isBlank()) names.add(String.valueOf(o));
        } else if (raw != null && !String.valueOf(raw).isBlank()) {
            names.add(String.valueOf(raw));
        }
        return names;
    }

    @Data
    public static class FaultRequest {
        @JsonProperty("lease_seconds")
        private Integer leaseSeconds;
        private List<FaultAgent.Fault> faults;
    }
}
