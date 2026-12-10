// GENERATED from libs/fault-agent/java/src/main/java/com/meridian/faultagent/MemoryLeakSimulator.java -- edit there, then run scripts/sync-fault-agent.sh
package com.meridian.faultagent;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.logging.Level;
import java.util.logging.Logger;

/**
 * The agent's 1-second housekeeping tick:
 * <ul>
 *   <li>expires the fault set when its lease lapses;</li>
 *   <li>drives {@code memory_leak}: retained heap grows linearly to {@code params.cap_mb}
 *       (default 512) over {@code params.ramp_seconds} (default 180), and is released as soon
 *       as the spec is gone (stop, replace or lease expiry).</li>
 * </ul>
 */
public class MemoryLeakSimulator {

    private static final Logger LOG = Logger.getLogger(MemoryLeakSimulator.class.getName());
    private static final int CHUNK_BYTES = 1024 * 1024;

    private final FaultRegistry registry;
    private final List<byte[]> retained = new ArrayList<>();
    private final ScheduledExecutorService ticker;
    private String leakId;
    private long leakStartedAt;

    public MemoryLeakSimulator(FaultRegistry registry) {
        this(registry, true);
    }

    MemoryLeakSimulator(FaultRegistry registry, boolean startTicker) {
        this.registry = registry;
        if (startTicker) {
            this.ticker = Executors.newSingleThreadScheduledExecutor(r -> {
                Thread t = new Thread(r, "fault-agent-ticker");
                t.setDaemon(true);
                return t;
            });
            this.ticker.scheduleAtFixedRate(this::tick, 1, 1, TimeUnit.SECONDS);
        } else {
            this.ticker = null;
        }
    }

    void tick() {
        try {
            registry.expireIfLapsed();
            sync();
        } catch (Throwable t) { // keep ticking even after an OutOfMemoryError
            LOG.log(Level.WARNING, "fault-agent tick failed: " + t);
        }
    }

    /** Reconcile retained memory with the active memory_leak spec (if any). */
    public synchronized void sync() {
        List<FaultSpec> leaks = registry.active(FaultRegistry.MEMORY_LEAK);
        if (leaks.isEmpty()) {
            release();
            return;
        }
        FaultSpec spec = leaks.get(0);
        if (!spec.getId().equals(leakId)) {
            release();
            leakId = spec.getId();
            leakStartedAt = System.currentTimeMillis();
        }
        long capMb = Math.max(1, spec.longParam("cap_mb", 512));
        long rampSeconds = Math.max(0, spec.longParam("ramp_seconds", 180));
        double progress = rampSeconds == 0 ? 1.0
                : Math.min(1.0, (System.currentTimeMillis() - leakStartedAt) / 1000.0 / rampSeconds);
        long targetMb = (long) Math.ceil(capMb * progress);
        try {
            while (retained.size() < targetMb) {
                byte[] chunk = new byte[CHUNK_BYTES];
                for (int i = 0; i < chunk.length; i += 4096) chunk[i] = 1; // touch every page
                retained.add(chunk);
            }
        } catch (OutOfMemoryError oom) {
            LOG.warning("fault-agent memory_leak: heap exhausted at " + retained.size() + " MB");
        }
    }

    private void release() {
        if (!retained.isEmpty()) LOG.info("fault-agent memory_leak: releasing " + retained.size() + " MB");
        retained.clear();
        leakId = null;
    }

    public synchronized int retainedMb() {
        return retained.size();
    }

    public void stop() {
        if (ticker != null) ticker.shutdownNow();
        synchronized (this) {
            release();
        }
    }
}
