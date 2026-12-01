// GENERATED from libs/fault-agent/java/src/main/java/com/meridian/faultagent/FaultMatcher.java -- edit there, then run scripts/sync-fault-agent.sh
package com.meridian.faultagent;

/**
 * Decides whether a fault spec applies to the current unit of work.
 *
 * <ul>
 *   <li>{@code match.route} (glob) / {@code match.method}: only HTTP requests can match them --
 *       a spec with a route never applies to background work.</li>
 *   <li>{@code match.entity_type}: the entity type of the request path
 *       ({@code /entities/<type>/...}) or of the background unit of work.</li>
 *   <li>{@code rate}: rolled once per unit of work (see {@link FaultContext}).</li>
 * </ul>
 */
public final class FaultMatcher {

    private FaultMatcher() { }

    public static boolean applies(FaultSpec spec, FaultContext ctx) {
        String route = spec.matchString("route");
        String method = spec.matchString("method");
        String entityType = spec.matchString("entity_type");

        boolean isRequest = ctx != null && ctx.path() != null;
        if ((route != null || method != null) && !isRequest) return false;
        if (route != null && !PathGlob.matches(route, ctx.path())) return false;
        if (method != null && !method.equalsIgnoreCase(ctx.method())) return false;
        if (entityType != null && (ctx == null || !entityType.equals(ctx.entityType()))) return false;
        return FaultContext.roll(spec);
    }

    /** Never fault the agent's own endpoint or health/actuator probes. */
    public static boolean isExcludedPath(String path) {
        if (path == null) return true;
        return path.startsWith("/admin") || path.startsWith("/health") || path.startsWith("/actuator");
    }

    /** Entity type from an entity-engine style path ({@code .../entities/<type>[/...]}), else null. */
    public static String entityTypeFromPath(String path) {
        if (path == null) return null;
        int i = path.indexOf("/entities/");
        if (i < 0) return null;
        String rest = path.substring(i + "/entities/".length());
        int slash = rest.indexOf('/');
        String type = slash < 0 ? rest : rest.substring(0, slash);
        return type.isBlank() ? null : type;
    }
}
