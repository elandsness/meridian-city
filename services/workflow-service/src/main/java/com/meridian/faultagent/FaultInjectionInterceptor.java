// GENERATED from libs/fault-agent/java/src/main/java/com/meridian/faultagent/FaultInjectionInterceptor.java -- edit there, then run scripts/sync-fault-agent.sh
package com.meridian.faultagent;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.web.servlet.HandlerInterceptor;

/**
 * {@code exception} faults: throws a real {@link FaultInjectedException} from inside the
 * dispatcher (after handler mapping), so it is recorded with a stack trace on the
 * controller span and goes through the service's normal exception handling (-> 500).
 */
public class FaultInjectionInterceptor implements HandlerInterceptor {

    private final FaultRegistry registry;

    public FaultInjectionInterceptor(FaultRegistry registry) {
        this.registry = registry;
    }

    @Override
    public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
        FaultContext ctx = FaultContext.current();
        if (ctx == null || FaultMatcher.isExcludedPath(ctx.path())) return true;
        for (FaultSpec spec : registry.active("exception")) {
            if (FaultMatcher.applies(spec, ctx)) {
                throw new FaultInjectedException(spec.stringParam("message",
                        "Injected failure while handling " + request.getMethod() + " " + ctx.path()));
            }
        }
        return true;
    }
}
