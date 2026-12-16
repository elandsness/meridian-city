package com.meridian.identity;

import com.meridian.industry.IndustryContextConfiguration;

import com.meridian.faultagent.FaultAgentConfiguration;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Import;
import org.springframework.scheduling.annotation.EnableScheduling;

@SpringBootApplication
@Import({IndustryContextConfiguration.class, FaultAgentConfiguration.class}) // FR-3 industry context + uniform /admin/faults agent (libs/fault-agent)
@EnableScheduling
public class IdentityServiceApplication {

    public static void main(String[] args) {
        SpringApplication.run(IdentityServiceApplication.class, args);
    }
}
