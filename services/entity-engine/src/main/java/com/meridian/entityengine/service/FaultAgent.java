package com.meridian.entityengine.service;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;
import lombok.Data;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Service;

import java.time.Instant;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;

@Slf4j
@Service
public class FaultAgent {

    /**
     * One fault spec from {@code PUT /admin/faults}. Explicit {@link JsonCreator} +
     * snake_case property names so deserialization never depends on Lombok/parameter-name
     * heuristics (a silent 400 on every PUT otherwise).
     */
    @Data
    public static class Fault {
        private final String id;
        private final String failureId;
        private final String type;
        private final double rate;
        private final Map<String, Object> match;
        private final Map<String, Object> params;

        @JsonCreator
        public Fault(@JsonProperty("id") String id,
                     @JsonProperty("failure_id") String failureId,
                     @JsonProperty("type") String type,
                     @JsonProperty("rate") Double rate,
                     @JsonProperty("match") Map<String, Object> match,
                     @JsonProperty("params") Map<String, Object> params) {
            this.id = id;
            this.failureId = failureId;
            this.type = type;
            this.rate = rate == null ? 1.0 : rate;
            this.match = match;
            this.params = params == null ? Map.of() : params;
        }
    }

    private final Map<String, Fault> activeFaults = new ConcurrentHashMap<>();
    private volatile Instant leaseExpiresAt = Instant.MIN;

    public void updateFaults(int leaseSeconds, List<Fault> faults) {
        this.leaseExpiresAt = Instant.now().plusSeconds(leaseSeconds);
        
        // Replace all faults
        activeFaults.clear();
        for (Fault f : faults) {
            activeFaults.put(f.getId(), f);
        }
        log.info("Fault agent updated: {} faults active, lease expires at {}", activeFaults.size(), leaseExpiresAt);
    }

    public void clearFaults() {
        activeFaults.clear();
        leaseExpiresAt = Instant.MIN;
        log.info("Fault agent cleared");
    }

    public Map<String, Fault> getActiveFaults() {
        return Collections.unmodifiableMap(activeFaults);
    }

    public Instant getLeaseExpiresAt() {
        return leaseExpiresAt;
    }

    public boolean isLeaseActive() {
        return Instant.now().isBefore(leaseExpiresAt);
    }

    public List<String> getCapabilities() {
        return List.of("latency", "http_error", "exception", "db_error", "db_unavailable", "business_exception");
    }
}
