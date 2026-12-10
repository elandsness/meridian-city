// GENERATED from libs/fault-agent/java/src/main/java/com/meridian/faultagent/FaultRegistry.java -- edit there, then run scripts/sync-fault-agent.sh
package com.meridian.faultagent;

import java.time.Clock;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.logging.Logger;

/**
 * The agent's state: the desired fault set plus its lease.
 *
 * <p>{@link #replace} swaps the whole set atomically (demo-control-api always sends the
 * complete desired set). When the lease lapses without a refresh everything is dropped,
 * so a dead demo-control-api can never leave a fault switched on.
 */
public class FaultRegistry {

    private static final Logger LOG = Logger.getLogger(FaultRegistry.class.getName());

    public static final List<String> HTTP_TYPES = List.of("latency", "http_error", "exception");
    public static final List<String> DB_TYPES = List.of("db_error", "db_unavailable");
    public static final String MEMORY_LEAK = "memory_leak";

    public record ApplyResult(List<String> applied, List<Map<String, String>> rejected) { }

    private record Snapshot(List<FaultSpec> specs, Instant expiresAt) { }

    private final String serviceName;
    private final Clock clock;
    private final List<FaultSpecHandler> handlers = new CopyOnWriteArrayList<>();
    private volatile boolean databaseAttached;
    private volatile Snapshot snapshot = new Snapshot(List.of(), Instant.MIN);

    public FaultRegistry(String serviceName) {
        this(serviceName, Clock.systemUTC());
    }

    public FaultRegistry(String serviceName, Clock clock) {
        this.serviceName = serviceName;
        this.clock = clock;
    }

    public String serviceName() { return serviceName; }

    public void addHandler(FaultSpecHandler handler) { handlers.add(handler); }

    /** Called when a DataSource was wrapped -- enables the DB fault types. */
    public void markDatabaseAttached() { databaseAttached = true; }

    public List<String> capabilities() {
        LinkedHashSet<String> caps = new LinkedHashSet<>(HTTP_TYPES);
        if (databaseAttached || FaultInjectingDataSource.anyCreated()) caps.addAll(DB_TYPES);
        caps.add(MEMORY_LEAK);
        for (FaultSpecHandler h : handlers) caps.addAll(h.types());
        return List.copyOf(caps);
    }

    private FaultSpecHandler handlerFor(String type) {
        for (FaultSpecHandler h : handlers) if (h.types().contains(type)) return h;
        return null;
    }

    /** Full replacement of the desired set under a new lease. Unsupported/invalid specs are rejected, not applied. */
    public synchronized ApplyResult replace(int leaseSeconds, List<FaultSpec> specs) {
        int lease = leaseSeconds > 0 ? leaseSeconds : 60;
        List<String> caps = capabilities();
        List<String> applied = new ArrayList<>();
        List<Map<String, String>> rejected = new ArrayList<>();
        List<FaultSpec> accepted = new ArrayList<>();
        Map<FaultSpecHandler, List<FaultSpec>> byHandler = new LinkedHashMap<>();
        for (FaultSpecHandler h : handlers) byHandler.put(h, new ArrayList<>());

        for (FaultSpec spec : specs == null ? List.<FaultSpec>of() : specs) {
            if (spec == null) continue;
            if (spec.getType() == null || !caps.contains(spec.getType())) {
                rejected.add(Map.of("id", spec.getId(), "reason", "Unsupported fault type: " + spec.getType()));
                continue;
            }
            FaultSpecHandler h = handlerFor(spec.getType());
            if (h != null) {
                String reason = h.validate(spec);
                if (reason != null) {
                    rejected.add(Map.of("id", spec.getId(), "reason", reason));
                    continue;
                }
                byHandler.get(h).add(spec);
            }
            accepted.add(spec);
            applied.add(spec.getId());
        }

        snapshot = new Snapshot(List.copyOf(accepted), clock.instant().plusSeconds(lease));
        byHandler.forEach((h, list) -> h.apply(List.copyOf(list), lease));
        return new ApplyResult(applied, rejected);
    }

    public synchronized void clear() {
        snapshot = new Snapshot(List.of(), Instant.MIN);
        for (FaultSpecHandler h : handlers) h.clear();
    }

    /** Active specs (empty once the lease has lapsed). */
    public List<FaultSpec> active() {
        Snapshot s = snapshot;
        return clock.instant().isBefore(s.expiresAt()) ? s.specs() : List.of();
    }

    public List<FaultSpec> active(String type) {
        List<FaultSpec> out = new ArrayList<>();
        for (FaultSpec s : active()) if (type.equals(s.getType())) out.add(s);
        return out;
    }

    public Instant leaseExpiresAt() {
        Snapshot s = snapshot;
        return clock.instant().isBefore(s.expiresAt()) ? s.expiresAt() : null;
    }

    /** Drop state whose lease has lapsed (called periodically). Returns true when it expired something. */
    public synchronized boolean expireIfLapsed() {
        Snapshot s = snapshot;
        if (!s.specs().isEmpty() && !clock.instant().isBefore(s.expiresAt())) {
            LOG.info("fault-agent: lease expired -- clearing " + s.specs().size() + " fault(s)");
            clear();
            return true;
        }
        return false;
    }
}
