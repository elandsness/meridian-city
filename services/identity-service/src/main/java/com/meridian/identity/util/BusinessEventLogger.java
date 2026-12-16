package com.meridian.identity.util;

import com.meridian.industry.IndustryContext;
import net.logstash.logback.argument.StructuredArguments;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * Structured Business Events for identity registration + the account-creation
 * lifecycle. Discriminator key: "event.type" (see docs/INSTRUMENTATION.md §3).
 * Feeds the "Identity Registration" and "[Meridian] Account Creation" business
 * flows (provision-dynatrace-business-config.py), which expect event.type values
 * "identity.registered" and "account.<stage>" respectively, correlated by
 * identity.id. Previously built these as a nested Map.of(...), a different
 * (unparsed) shape than every other service's BusinessEvents logger, logged
 * under the class logger instead of "BusinessEvents", and with no JSON log
 * encoder configured at all -- so even a successful call never reached
 * Dynatrace as a business event. Map.of also throws NullPointerException on
 * any null value, crashing every registration that omitted the optional
 * zoneId field.
 */
@Component
public class BusinessEventLogger {

    private static final Logger BUSINESS_EVENTS = LoggerFactory.getLogger("BusinessEvents");
    @Value("${meridian.observability.entity-types.account:account}")
    private String accountType;

    public void identityRegistered(String identityId, String email, String zoneId) {
        logGlobalAccountEvent("citizen.registered",
                StructuredArguments.keyValue("event.type", "citizen.registered"),
                StructuredArguments.keyValue(accountType + ".id", identityId),
                StructuredArguments.keyValue("email", email),
                StructuredArguments.keyValue("zone_id", zoneId),
                StructuredArguments.keyValue("registration_source", "portal"));
    }

    public void accountLifecycle(String eventType, String identityId, String email) {
        logGlobalAccountEvent(eventType,
                StructuredArguments.keyValue("event.type", eventType),
                StructuredArguments.keyValue(accountType + ".id", identityId),
                StructuredArguments.keyValue("email", email));
    }

    /**
     * FR-5.12: account events (signup, verification, activation, login)
     * describe the SHARED customer pool -- their log lines carry
     * meridian.industry=global whatever industry the request came from.
     * The MDC request industry is OVERRIDDEN for the duration of the call
     * (and restored after), not emitted alongside a second key: the JSON
     * encoder renders MDC fields, so a structured-arg duplicate would put
     * two meridian.industry keys on every line. Spans and every other log
     * keep the request context like every other service (AC-3).
     */
    private void logGlobalAccountEvent(String message, Object... args) {
        String previous = MDC.get(IndustryContext.MDC_KEY);
        MDC.put(IndustryContext.MDC_KEY, "global");
        try {
            BUSINESS_EVENTS.info(message, args);
        } finally {
            if (previous != null) {
                MDC.put(IndustryContext.MDC_KEY, previous);
            } else {
                MDC.remove(IndustryContext.MDC_KEY);
            }
        }
    }
}