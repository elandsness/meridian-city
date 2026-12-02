// GENERATED from libs/fault-agent/java/src/main/java/com/meridian/faultagent/FaultInjectedException.java -- edit there, then run scripts/sync-fault-agent.sh
package com.meridian.faultagent;

/** Thrown by the {@code exception} fault type so a real stack trace lands on the request span. */
public class FaultInjectedException extends RuntimeException {
    public FaultInjectedException(String message) {
        super(message);
    }
}
