package com.meridian.journey;

import com.meridian.industry.IndustryContextConfiguration;

import com.meridian.faultagent.FaultAgentConfiguration;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Import;
import org.springframework.scheduling.annotation.EnableScheduling;

/**
 * Generic journey service — merges the former flight-ops and passenger-service into a
 * single configurable journey engine.
 *
 * <p>Same services, different skin: journey stages, transitions, and position
 * interpolation are driven by industry config rather than hardcoded domain concepts.
 * In an airport, this handles flights and passengers; in a hospital, it could handle
 * patient journeys; in a bank, loan processing journeys; etc.
 */
@SpringBootApplication
@Import({IndustryContextConfiguration.class, FaultAgentConfiguration.class}) // FR-3 industry context + uniform /admin/faults agent (libs/fault-agent)
@EnableScheduling
public class JourneyServiceApplication {

    public static void main(String[] args) {
        SpringApplication.run(JourneyServiceApplication.class, args);
    }
}
