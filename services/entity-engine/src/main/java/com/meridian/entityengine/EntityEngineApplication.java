package com.meridian.entityengine;

import com.meridian.faultagent.FaultAgentConfiguration;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Import;
import org.springframework.scheduling.annotation.EnableScheduling;

@SpringBootApplication
@Import(FaultAgentConfiguration.class) // uniform /admin/faults agent (libs/fault-agent)
@EnableScheduling
public class EntityEngineApplication {
    public static void main(String[] args) {
        SpringApplication.run(EntityEngineApplication.class, args);
    }
}
