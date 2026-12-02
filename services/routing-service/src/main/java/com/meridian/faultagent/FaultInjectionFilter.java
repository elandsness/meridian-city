// GENERATED from libs/fault-agent/java/src/main/java/com/meridian/faultagent/FaultInjectionFilter.java -- edit there, then run scripts/sync-fault-agent.sh
package com.meridian.faultagent;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.core.Ordered;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ThreadLocalRandom;

/**
 * HTTP faults, inside the server request span: {@code latency} (sleep) and
 * {@code http_error} (short-circuit with {@code params.status}). Also opens the
 * per-request {@link FaultContext} that DB faults and the exception interceptor match against.
 */
public class FaultInjectionFilter extends OncePerRequestFilter implements Ordered {

    private final FaultRegistry registry;

    public FaultInjectionFilter(FaultRegistry registry) {
        this.registry = registry;
    }

    @Override
    public int getOrder() {
        return Ordered.HIGHEST_PRECEDENCE + 100;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String path = request.getRequestURI();
        if (FaultMatcher.isExcludedPath(path)) {
            chain.doFilter(request, response);
            return;
        }
        FaultContext ctx = FaultContext.enterRequest(path, request.getMethod(), FaultMatcher.entityTypeFromPath(path));
        try {
            long delay = 0;
            FaultSpec error = null;
            for (FaultSpec spec : registry.active()) {
                if ("latency".equals(spec.getType()) && FaultMatcher.applies(spec, ctx)) {
                    delay += delayMs(spec);
                } else if ("http_error".equals(spec.getType()) && error == null && FaultMatcher.applies(spec, ctx)) {
                    error = spec;
                }
            }
            if (delay > 0) sleep(delay);
            if (error != null) {
                writeError(response, error);
                return;
            }
            chain.doFilter(request, response);
        } finally {
            FaultContext.exit();
        }
    }

    static long delayMs(FaultSpec spec) {
        long delay = spec.longParam("delay_ms", 1000);
        long jitter = spec.longParam("jitter_ms", 0);
        if (jitter > 0) delay += ThreadLocalRandom.current().nextLong(-jitter, jitter + 1);
        return Math.max(0, delay);
    }

    static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private static void writeError(HttpServletResponse response, FaultSpec spec) throws IOException {
        int status = (int) spec.longParam("status", 503);
        if (status < 400 || status > 599) status = 503;
        String message = spec.stringParam("message", "Service unavailable");
        response.setStatus(status);
        response.setContentType("application/json");
        response.setCharacterEncoding(StandardCharsets.UTF_8.name());
        response.getWriter().write("{\"error\":" + jsonString(message) + ",\"status\":" + status + ",\"fault_injected\":true}");
    }

    static String jsonString(String s) {
        StringBuilder b = new StringBuilder("\"");
        for (char c : s.toCharArray()) {
            switch (c) {
                case '"' -> b.append("\\\"");
                case '\\' -> b.append("\\\\");
                case '\n' -> b.append("\\n");
                case '\r' -> b.append("\\r");
                case '\t' -> b.append("\\t");
                default -> { if (c < 0x20) b.append(String.format("\\u%04x", (int) c)); else b.append(c); }
            }
        }
        return b.append('"').toString();
    }
}
