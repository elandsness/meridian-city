package com.meridian.routing;

import com.meridian.industry.IndustryContextConfiguration;

import com.meridian.faultagent.FaultAgentConfiguration;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Import;

@SpringBootApplication
@Import({IndustryContextConfiguration.class, FaultAgentConfiguration.class}) // FR-3 industry context + uniform /admin/faults agent (libs/fault-agent)
public class RoutingServiceApplication {
    public static void main(String[] args) {
        SpringApplication.run(RoutingServiceApplication.class, args);
    }
}
