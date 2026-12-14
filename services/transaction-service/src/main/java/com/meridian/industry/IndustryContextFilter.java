// GENERATED from libs/industry-context/java/src/main/java/com/meridian/industry/IndustryContextFilter.java -- edit there, then run scripts/sync-industry-context.sh
package com.meridian.industry;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;

/**
 * Puts the {@code X-Meridian-Industry} header of every inbound request into
 * the {@link IndustryContext} (ThreadLocal + MDC) for the duration of the
 * request. Downstream services trust the header: the api-gateway is the
 * authority that validates it (FR-3.2), so this filter only reads.
 */
public class IndustryContextFilter extends OncePerRequestFilter {

    @Override
    protected void doFilterInternal(HttpServletRequest request,
                                      HttpServletResponse response,
                                      FilterChain filterChain) throws ServletException, IOException {
        IndustryContext.set(IndustryContext.fromHeaderValue(request.getHeader(IndustryContext.HEADER)));
        try {
            filterChain.doFilter(request, response);
        } finally {
            IndustryContext.set(null);
        }
    }
}