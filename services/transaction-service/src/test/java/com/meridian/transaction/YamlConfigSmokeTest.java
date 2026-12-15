package com.meridian.transaction;

import org.junit.jupiter.api.Test;
import org.springframework.boot.env.YamlPropertySourceLoader;
import org.springframework.core.env.PropertySource;
import org.springframework.core.io.FileSystemResource;

import java.io.File;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

/**
 * Boot-smoke for the config layer (PR 201 review, blocker 1): loads the real
 * application.yml through Spring's own YamlPropertySourceLoader and asserts the
 * merged kafka producer config resolves. Sibling duplicate keys fail here or in
 * the CI yaml-duplicate lint -- never unit-only again.
 */
class YamlConfigSmokeTest {

    @Test
    void applicationYamlLoadsAndProducerConfigResolves() throws Exception {
        File yml = new File("src/main/resources/application.yml");
        assertTrue(yml.isFile(), "application.yml must exist next to the app");
        List<PropertySource<?>> sources = new YamlPropertySourceLoader()
                .load("application", new FileSystemResource(yml));
        assertEquals(1, sources.size());
        var env = sources.get(0);

        assertEquals("com.meridian.industry.IndustryProducerInterceptor",
                env.getProperty("spring.kafka.producer.properties[interceptor.classes]"));
        assertEquals("false",
                String.valueOf(env.getProperty("spring.kafka.producer.properties.spring.json.add.type.headers")));
        assertEquals("org.apache.kafka.common.serialization.StringSerializer",
                env.getProperty("spring.kafka.producer.key-serializer"));
        assertNotNull(env.getProperty("spring.flyway.locations"));
        assertNotNull(env.getProperty("server.port"));
    }
}