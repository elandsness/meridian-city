package com.meridian.entityengine.config;

import com.meridian.entityengine.service.FaultAgent;
import jakarta.servlet.*;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.util.Map;
import java.util.Random;
import java.util.concurrent.ThreadLocalRandom;

@Slf4j
@Component
@Order(1)
@RequiredArgsConstructor
public class FaultInterceptorFilter implements Filter {

    private final FaultAgent faultAgent;
    private final Random random = new Random();

    @Override
    public void doFilter(ServletRequest request, ServletResponse response, FilterChain chain) throws IOException, ServletException {
        HttpServletRequest req = (HttpServletRequest) request;
        HttpServletResponse res = (HttpServletResponse) response;

        String path = req.getRequestURI();
        if (path.startsWith("/admin") || path.startsWith("/health")) {
            chain.doFilter(request, response);
            return;
        }

        if (!faultAgent.isLeaseActive()) {
            chain.doFilter(request, response);
            return;
        }

        for (FaultAgent.Fault f : faultAgent.getActiveFaults().values()) {
            if (shouldApply(f, req)) {
                if ("latency".equals(f.getType())) {
                    applyLatency(f);
                } else if ("http_error".equals(f.getType())) {
                    res.sendError(500, "Fault Injection: HTTP Error");
                    return;
                } else if ("exception".equals(f.getType())) {
                    throw new RuntimeException("Fault Injection: Exception");
                }
            }
        }

        chain.doFilter(request, response);
    }

    private boolean shouldApply(FaultAgent.Fault f, HttpServletRequest req) {
        if (random.nextDouble() >= f.getRate()) return false;

        Map<String, Object> match = f.getMatch();
        if (match == null) return true;

        // Route glob match (simple version for now)
        String route = (String) match.get("route");
        if (route != null && !pathMatches(route, req.getRequestURI())) return false;

        // Method match
        String method = (String) match.get("method");
        if (method != null && !method.equalsIgnoreCase(req.getMethod())) return false;

        return true;
    }

    private boolean pathMatches(String pattern, String path) {
        String regex = pattern.replace("**", ".*").replace("*", "[^/]*");
        return path.matches(regex);
    }

    private void applyLatency(FaultAgent.Fault f) {
        Map<String, Object> params = f.getParams();
        long delay = 0;
        if (params != null) {
            delay = ((Number) params.getOrDefault("delay_ms", 0)).longValue();
            long jitter = ((Number) params.getOrDefault("jitter_ms", 0)).longValue();
            if (jitter > 0) {
                delay += ThreadLocalRandom.current().nextLong(-jitter, jitter);
            }
        }
        try {
            Thread.sleep(Math.max(0, delay));
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
