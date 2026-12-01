// GENERATED from libs/fault-agent/java/src/main/java/com/meridian/faultagent/FaultAgentController.java -- edit there, then run scripts/sync-fault-agent.sh
package com.meridian.faultagent;

import com.fasterxml.jackson.annotation.JsonProperty;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Uniform fault-agent API (identical on every service). Cluster-internal: not routed
 * by api-gateway.
 * <ul>
 *   <li>{@code PUT /admin/faults} {lease_seconds, faults[]} -- replace the whole desired set</li>
 *   <li>{@code GET /admin/faults} -- service, capabilities, lease, live faults</li>
 *   <li>{@code DELETE /admin/faults} -- clear everything now</li>
 * </ul>
 */
@RestController
@RequestMapping("/admin/faults")
public class FaultAgentController {

    private final FaultRegistry registry;
    private final MemoryLeakSimulator memoryLeak;

    public FaultAgentController(FaultRegistry registry, MemoryLeakSimulator memoryLeak) {
        this.registry = registry;
        this.memoryLeak = memoryLeak;
    }

    public static class FaultRequest {
        private final Integer leaseSeconds;
        private final List<FaultSpec> faults;

        @com.fasterxml.jackson.annotation.JsonCreator
        public FaultRequest(@JsonProperty("lease_seconds") Integer leaseSeconds,
                            @JsonProperty("faults") List<FaultSpec> faults) {
            this.leaseSeconds = leaseSeconds;
            this.faults = faults == null ? List.of() : faults;
        }

        public Integer getLeaseSeconds() { return leaseSeconds; }
        public List<FaultSpec> getFaults() { return faults; }
    }

    @GetMapping
    public Map<String, Object> status() {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("service", registry.serviceName());
        body.put("capabilities", registry.capabilities());
        body.put("lease_expires_at", registry.leaseExpiresAt() == null ? null : registry.leaseExpiresAt().toString());
        body.put("faults", registry.active());
        body.put("memory_leak_retained_mb", memoryLeak.retainedMb());
        return body;
    }

    @PutMapping
    public ResponseEntity<Map<String, Object>> replace(@RequestBody FaultRequest request) {
        int lease = request.getLeaseSeconds() == null ? 60 : request.getLeaseSeconds();
        FaultRegistry.ApplyResult result = registry.replace(lease, request.getFaults());
        memoryLeak.sync();
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("applied", result.applied());
        body.put("rejected", result.rejected());
        return ResponseEntity.ok(body);
    }

    @DeleteMapping
    public Map<String, Object> clear() {
        registry.clear();
        memoryLeak.sync();
        return Map.of("status", "cleared");
    }
}
