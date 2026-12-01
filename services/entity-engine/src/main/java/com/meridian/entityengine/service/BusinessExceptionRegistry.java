package com.meridian.entityengine.service;

import org.springframework.stereotype.Component;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Registry for active business exceptions.
 * Filled by the Fault Agent in Phase 2.
 */
@Component
public class BusinessExceptionRegistry {

    public record ExceptionState(double rate, String salt, String faultId) {}

    private final Map<String, ExceptionState> exceptions = new ConcurrentHashMap<>();

    public ExceptionState get(String name) {
        return exceptions.get(name);
    }

    public void configure(String name, double rate, String salt, String faultId) {
        exceptions.put(name, new ExceptionState(rate, salt, faultId));
    }

    public void remove(String name) {
        exceptions.remove(name);
    }

    public void clear() {
        exceptions.clear();
    }

    public Map<String, ExceptionState> snapshot() {
        return Map.copyOf(exceptions);
    }
}
