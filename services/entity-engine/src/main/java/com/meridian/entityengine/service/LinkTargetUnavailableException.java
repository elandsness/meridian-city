package com.meridian.entityengine.service;

/**
 * A required {@code linkOnCreate} found no candidate to link to right now (e.g. no
 * passenger in flight yet, just after startup). Transient, not a config error --
 * config problems that can never resolve are rejected at startup by
 * EntityConfigLoader. The generator simply retries on a later tick; client creates
 * get a 503 so callers know to retry rather than fix their request.
 */
public class LinkTargetUnavailableException extends IllegalStateException {

    private final String entityType;
    private final String targetEntityType;

    public LinkTargetUnavailableException(String entityType, String refField, String targetEntityType) {
        super("Cannot create " + entityType + " yet: linkOnCreate." + refField
                + " is required but no " + targetEntityType + " is available to link to");
        this.entityType = entityType;
        this.targetEntityType = targetEntityType;
    }

    public String getEntityType() { return entityType; }

    public String getTargetEntityType() { return targetEntityType; }
}
