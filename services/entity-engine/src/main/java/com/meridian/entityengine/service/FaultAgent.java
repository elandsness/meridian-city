package com.meridian.entityengine.service;

import lombok.Data;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Service;

import java.time.Instant;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;

@Slf4j
@Service
public class FaultAgent {

    @Data
    public static class Fault {
        private final String id;
        private final String failureId;
        private final String type;
        private final double rate;
        private final Map<String, Object> match;
        private final Map<String, Object> params;
    }

    private final Map<String, Fault> activeFaults = new ConcurrentHashMap<>();
    private Instant leaseExpiresAt = Instant.MIN;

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
