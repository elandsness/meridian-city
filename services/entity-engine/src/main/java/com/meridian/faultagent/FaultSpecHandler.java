// GENERATED from libs/fault-agent/java/src/main/java/com/meridian/faultagent/FaultSpecHandler.java -- edit there, then run scripts/sync-fault-agent.sh
package com.meridian.faultagent;

import java.util.List;
import java.util.Set;

/**
 * Service-specific fault types (e.g. entity-engine's {@code business_exception}).
 * Any Spring bean implementing this is picked up by the agent: its types are added to
 * the advertised capabilities and it receives the accepted specs of those types on
 * every {@code PUT /admin/faults} (full replacement) and on clear / lease expiry.
 */
public interface FaultSpecHandler {

    /** Fault types this handler implements. */
    Set<String> types();

    /** Return a rejection reason for an invalid spec, or null to accept it. */
    default String validate(FaultSpec spec) {
        return null;
    }

    /** Replace the active specs of this handler's types (may be empty). */
    void apply(List<FaultSpec> specs, int leaseSeconds);

    /** Drop everything (DELETE /admin/faults or lease expiry). */
    void clear();
}
