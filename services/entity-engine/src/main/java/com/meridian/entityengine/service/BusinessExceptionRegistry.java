package com.meridian.entityengine.service;

import org.springframework.stereotype.Component;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.util.Map;
import java.util.zip.CRC32;

/**
 * Active business exceptions (docs/plans: "Entity DSL change: business exceptions").
 *
 * <p>A transition declaring {@code exception: <name>} only ever fires while an active
 * {@code business_exception} fault names it (or names {@code "*"}). With nothing active the
 * engine skips it, so every flow takes the success sibling -- the baseline is strictly 0%.
 *
 * <p>The whole set is REPLACED on every {@code PUT /admin/faults} (demo-control-api always sends
 * the complete desired set) and expires with the lease, so a stopped failure -- or a dead
 * demo-control-api -- can never leave exceptions switched on.
 *
 * <p>Flow selection is deterministic per flow instance: {@code crc32(entityId + ":" + salt) / 2^32 < rate}.
 * The same entity therefore either always or never takes the exception, at every targeted step.
 */
@Component
public class BusinessExceptionRegistry {

    public static final String WILDCARD = "*";

    public record ExceptionState(double rate, String salt, String faultId) {}

    private record Snapshot(Map<String, ExceptionState> byName, Instant expiresAt) {}

    private final Clock clock;
    private volatile Snapshot snapshot = new Snapshot(Map.of(), Instant.MIN);

    public BusinessExceptionRegistry() {
        this(Clock.systemUTC());
    }

    BusinessExceptionRegistry(Clock clock) {
        this.clock = clock;
    }

    /** Atomically replace every active exception. {@code byName} may contain {@link #WILDCARD}. */
    public void replaceAll(Map<String, ExceptionState> byName, int leaseSeconds) {
        snapshot = new Snapshot(Map.copyOf(byName), clock.instant().plusSeconds(Math.max(0, leaseSeconds)));
    }

    public void clear() {
        snapshot = new Snapshot(Map.of(), Instant.MIN);
    }

    /** The state governing {@code exceptionName}, or null when it is inactive (or the lease lapsed). */
    public ExceptionState get(String exceptionName) {
        Snapshot s = snapshot;
        if (!clock.instant().isBefore(s.expiresAt())) return null;
        ExceptionState exact = s.byName().get(exceptionName);
        return exact != null ? exact : s.byName().get(WILDCARD);
    }

    /** True when this flow instance is one of the N% selected for {@code exceptionName}. */
    public boolean shouldTake(String exceptionName, String entityId) {
        ExceptionState state = get(exceptionName);
        if (state == null || state.rate() <= 0) return false;
        if (state.rate() >= 1) return true;
        return bucket(entityId, state.salt()) < state.rate();
    }

    /** Uniform value in [0, 1) derived from the entity id and the failure's salt. */
    static double bucket(String entityId, String salt) {
        CRC32 crc = new CRC32();
        crc.update((String.valueOf(entityId) + ":" + String.valueOf(salt)).getBytes(StandardCharsets.UTF_8));
        return crc.getValue() / 4294967296.0; // 2^32
    }

    public Map<String, ExceptionState> snapshot() {
        Snapshot s = snapshot;
        return clock.instant().isBefore(s.expiresAt()) ? s.byName() : Map.of();
    }
}
