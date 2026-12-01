// GENERATED from libs/fault-agent/java/src/main/java/com/meridian/faultagent/FaultContext.java -- edit there, then run scripts/sync-fault-agent.sh
package com.meridian.faultagent;

import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ThreadLocalRandom;
import java.util.function.Supplier;

/**
 * Per-thread "unit of work" the agent matches DB faults against: the HTTP request
 * being served (path/method/entity type), or a background unit of work such as one
 * entity being advanced by a scheduler ({@link #runAs}).
 *
 * <p>Rate decisions are cached per fault id for the lifetime of the unit of work, so
 * a request (or entity) either fails all of its DB calls or none -- a rate of 0.4 means
 * ~40% of requests, not "almost every request that makes several queries".
 */
public final class FaultContext {

    private static final ThreadLocal<FaultContext> CURRENT = new ThreadLocal<>();

    private final String path;
    private final String method;
    private final String entityType;
    private final Map<String, Boolean> decisions = new HashMap<>();

    FaultContext(String path, String method, String entityType) {
        this.path = path;
        this.method = method;
        this.entityType = entityType;
    }

    public String path() { return path; }
    public String method() { return method; }
    public String entityType() { return entityType; }

    public static FaultContext current() {
        return CURRENT.get();
    }

    static FaultContext enterRequest(String path, String method, String entityType) {
        FaultContext ctx = new FaultContext(path, method, entityType);
        CURRENT.set(ctx);
        return ctx;
    }

    static void exit() {
        CURRENT.remove();
    }

    /** Run background work (scheduler/consumer) as one unit of work, optionally for an entity type. */
    public static <T> T runAs(String entityType, Supplier<T> work) {
        FaultContext previous = CURRENT.get();
        CURRENT.set(new FaultContext(null, null, entityType));
        try {
            return work.get();
        } finally {
            if (previous == null) CURRENT.remove(); else CURRENT.set(previous);
        }
    }

    public static void runAs(String entityType, Runnable work) {
        runAs(entityType, () -> { work.run(); return null; });
    }

    /** Roll {@code rate} once per unit of work per fault (or every call when there is no unit of work). */
    static boolean roll(FaultSpec spec) {
        FaultContext ctx = CURRENT.get();
        if (spec.getRate() >= 1.0) return true;
        if (spec.getRate() <= 0.0) return false;
        if (ctx == null) return ThreadLocalRandom.current().nextDouble() < spec.getRate();
        return ctx.decisions.computeIfAbsent(spec.getId(), k -> ThreadLocalRandom.current().nextDouble() < spec.getRate());
    }
}
