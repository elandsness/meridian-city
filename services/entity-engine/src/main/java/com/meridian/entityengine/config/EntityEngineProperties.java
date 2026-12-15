package com.meridian.entityengine.config;

import lombok.Data;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.stereotype.Component;

import java.util.List;

@Component
@ConfigurationProperties(prefix = "entity-engine")
@Data
public class EntityEngineProperties {

    /** Spring resource location of the entity-config JSON (classpath: or a filesystem path). */
    private String configPath = "classpath:dev-entity-config.json";

    /**
     * demo-control-api base URL for the industry config feed (FR-4.3). Empty = file-only
     * mode (single install-time industry, the pre-Phase-2 behaviour). The feed supplies
     * per-industry entity definitions at runtime; the mounted entity-config.json stays the
     * startup seed / last-known-good (FR-4.6).
     */
    private String demoControlUrl = "";

    /** The role of this instance (e.g. 'customer', 'ops'). Used to discover owned entities. */
    private String serviceRole = "";

    private long schedulerFixedDelayMs = 5000;

    private String kafkaGroupId = "entity-engine-group";

    private boolean kafkaTriggersEnabled = false;
}
