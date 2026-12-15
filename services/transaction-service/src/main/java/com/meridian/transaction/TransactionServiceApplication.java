package com.meridian.transaction;

import com.meridian.industry.IndustryContextConfiguration;

import com.meridian.faultagent.FaultAgentConfiguration;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Import;
import org.springframework.scheduling.annotation.EnableScheduling;

/**
 * Generic transaction service — merges the former commerce-service (carts, orders,
 * fulfillment) and billing-service (tax bills, payment processing) into a single
 * configurable transaction engine.
 *
 * <p>Same services, different skin: order fulfillment state machine, bill generation
 * rules, and payment processing are driven by industry config rather than hardcoded
 * domain concepts.
 */
@SpringBootApplication
@Import({IndustryContextConfiguration.class, FaultAgentConfiguration.class}) // FR-3 industry context + uniform /admin/faults agent (libs/fault-agent)
@EnableScheduling
public class TransactionServiceApplication {

    public static void main(String[] args) {
        SpringApplication.run(TransactionServiceApplication.class, args);
    }
}
