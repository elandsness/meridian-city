package com.meridian.entityengine.web;

import com.meridian.entityengine.service.BusinessExceptionRegistry;
import com.meridian.entityengine.service.FaultAgent;
import lombok.RequiredArgsConstructor;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.util.*;

@RestController
@RequestMapping("/admin/faults")
@RequiredArgsConstructor
public class FaultAgentController {

    private final FaultAgent faultAgent;
    private final BusinessExceptionRegistry exceptionRegistry;

    @GetMapping
    public ResponseEntity<?> getStatus() {
        Map<String, Object> response = new LinkedHashMap<>();
        response.put("service", "customer-entity-service");
        response.put("capabilities", faultAgent.getCapabilities());
        response.put("lease_expires_at", faultAgent.getLeaseExpiresAt());
        response.put("faults", faultAgent.getActiveFaults().values());
        return ResponseEntity.ok(response);
    }

    @PutMapping
    public ResponseEntity<?> updateFaults(@RequestBody FaultRequest request) {
        List<String> applied = new ArrayList<>();
        List<Map<String, String>> rejected = new ArrayList<>();

        for (FaultAgent.Fault f : request.getFaults()) {
            if (!faultAgent.getCapabilities().contains(f.getType())) {
                rejected.add(Map.of("id", f.getId(), "reason", "Unsupported fault type: " + f.getType()));
                continue;
            }
            
            // For business exceptions, we update the registry
            if ("business_exception".equals(f.getType())) {
                String exceptionName = (String) f.getParams().get("exception");
                if (exceptionName == null) {
                    rejected.add(Map.of("id", f.getId(), "reason", "Missing 'exception' parameter"));
                    continue;
                }
                exceptionRegistry.set(exceptionName, f.getRate(), (String) f.getParams().getOrDefault("salt", UUID.randomUUID().toString()), f.getId());
            }
            
            applied.add(f.getId());
        }

        faultAgent.updateFaults(request.getLeaseSeconds(), request.getFaults());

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

    @lombok.Data
    public static class FaultRequest {
        private int leaseSeconds;
        private List<FaultAgent.Fault> faults;
    }
}
