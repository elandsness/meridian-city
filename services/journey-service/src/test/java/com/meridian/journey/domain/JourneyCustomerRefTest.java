package com.meridian.journey.domain;

import com.meridian.industry.IndustryContext;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;

/**
 * FR-5.10/FR-6.5: a customer reference (related_id) is the one link allowed to
 * resolve outside an industry -- the same customer appears in several
 * industries' journeys under the same reference, while every row stays scoped
 * to exactly one industry.
 */
class JourneyCustomerRefTest {

    @AfterEach
    void clear() {
        IndustryContext.set(null);
        org.slf4j.MDC.remove(IndustryContext.MDC_KEY);
    }

    @Test
    void oneCustomerReferenceSpansIndustriesWhileRowsStayScoped() {
        String customerRef = "customer-42";

        IndustryContext.set("airport");
        Journey airportJourney = Journey.create("flight", "Airport Express", "user-1", customerRef,
                "outbound", "AUS", "DAL", null, "initiated");
        airportJourney.stampIndustry();

        IndustryContext.set("shipping");
        Journey shippingJourney = Journey.create("container", "Shipping Lane", "user-1", customerRef,
                "outbound", "PORT-A", "PORT-B", null, "initiated");
        shippingJourney.stampIndustry();

        // The customer reference is the same string in both industries (FR-5.10)...
        assertEquals(customerRef, airportJourney.getRelatedId());
        assertEquals(customerRef, shippingJourney.getRelatedId());
        // ...while each row belongs to exactly one industry (FR-6.5).
        assertEquals("airport", airportJourney.getIndustryId());
        assertEquals("shipping", shippingJourney.getIndustryId());
        assertNotEquals(airportJourney.getIndustryId(), shippingJourney.getIndustryId());
    }
}