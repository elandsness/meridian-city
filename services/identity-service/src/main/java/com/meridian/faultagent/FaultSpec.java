// GENERATED from libs/fault-agent/java/src/main/java/com/meridian/faultagent/FaultSpec.java -- edit there, then run scripts/sync-fault-agent.sh
package com.meridian.faultagent;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * One fault spec as sent by demo-control-api in {@code PUT /admin/faults}.
 * Explicit creator + snake_case names so binding never depends on the service's
 * ObjectMapper naming strategy or on compiler parameter names.
 */
public final class FaultSpec {

    private final String id;
    private final String failureId;
    private final String type;
    private final double rate;
    private final Map<String, Object> match;
    private final Map<String, Object> params;

    @JsonCreator
    public FaultSpec(@JsonProperty("id") String id,
                     @JsonProperty("failure_id") String failureId,
                     @JsonProperty("type") String type,
                     @JsonProperty("rate") Double rate,
                     @JsonProperty("match") Map<String, Object> match,
                     @JsonProperty("params") Map<String, Object> params) {
        this.id = id == null ? "" : id;
        this.failureId = failureId;
        this.type = type;
        double r = rate == null ? 1.0 : rate;
        this.rate = Math.max(0.0, Math.min(1.0, r));
        this.match = match == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(match));
        this.params = params == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(params));
    }

    @JsonProperty("id") public String getId() { return id; }
    @JsonProperty("failure_id") public String getFailureId() { return failureId; }
    @JsonProperty("type") public String getType() { return type; }
    @JsonProperty("rate") public double getRate() { return rate; }
    @JsonProperty("match") public Map<String, Object> getMatch() { return match; }
    @JsonProperty("params") public Map<String, Object> getParams() { return params; }

    /** Match field as a non-blank string, or null. */
    public String matchString(String key) {
        Object v = match.get(key);
        if (v == null) return null;
        String s = String.valueOf(v);
        return s.isBlank() ? null : s;
    }

    public long longParam(String key, long def) {
        Object v = params.get(key);
        if (v instanceof Number n) return n.longValue();
        if (v != null) {
            try { return (long) Double.parseDouble(String.valueOf(v)); } catch (NumberFormatException ignored) { }
        }
        return def;
    }

    public String stringParam(String key, String def) {
        Object v = params.get(key);
        return v == null || String.valueOf(v).isBlank() ? def : String.valueOf(v);
    }
}
