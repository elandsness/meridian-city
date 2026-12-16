// GENERATED from libs/industry-context/java/src/main/java/com/meridian/industry/IndustryContext.java -- edit there, then run scripts/sync-industry-context.sh
package com.meridian.industry;

/**
 * Meridian industry request context (Phase 2, FR-3) -- see libs/industry-context.
 *
 * <p>The industry travels as the {@code X-Meridian-Industry} header. Every
 * service reads it into this context on inbound HTTP, forwards it on outbound
 * HTTP, and sets it as a Kafka message header on every produce (FR-3.3).
 *
 * <p>The context is a plain ThreadLocal mirror of the MDC key
 * {@code meridian.industry}: LogstashEncoder emits the MDC, so every log line
 * for a request carries the industry (FR-3 tagging table).
 */
public final class IndustryContext {

    public static final String HEADER = "X-Meridian-Industry";
    public static final String MDC_KEY = "meridian.industry";

    private static final ThreadLocal<String> CURRENT = new ThreadLocal<>();

    /** Install-time default industry (INDUSTRY_ID env), for threads with no request context. */
    private static volatile String configuredDefault;

    private IndustryContext() {
    }

    /** Set the install-time default industry used when no request context exists. */
    public static void setConfiguredDefault(String industryId) {
        configuredDefault = (industryId == null || industryId.isEmpty()) ? null : industryId;
    }

    /** The configured install-time default industry, or null. */
    public static String configuredDefault() {
        return configuredDefault;
    }

    /** current() when set, else the configured default: the FR-5.3 scoping key. */
    public static String currentOrConfigured() {
        String c = CURRENT.get();
        return c != null ? c : configuredDefault;
    }

    /** The industry for the current thread, or null outside a request. */
    public static String current() {
        return CURRENT.get();
    }

    /** Set the context (and MDC). Null clears it. */
    public static void set(String industryId) {
        if (industryId == null || industryId.isEmpty()) {
            CURRENT.remove();
            org.slf4j.MDC.remove(MDC_KEY);
        } else {
            CURRENT.set(industryId);
            org.slf4j.MDC.put(MDC_KEY, industryId);
        }
    }

    /** Run fn with an industry in context (generator loops, FR-6.2). */
    public static void run(String industryId, Runnable fn) {
        String previous = CURRENT.get();
        set(industryId);
        try {
            fn.run();
        } finally {
            set(previous);
        }
    }

    /** Extract the industry from a header value, trimmed; null when absent. */
    public static String fromHeaderValue(String value) {
        if (value == null) {
            return null;
        }
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }
}