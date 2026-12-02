package com.meridian.faultagent;

/** Thrown by the {@code exception} fault type so a real stack trace lands on the request span. */
public class FaultInjectedException extends RuntimeException {
    public FaultInjectedException(String message) {
        super(message);
    }
}
