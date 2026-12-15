package com.meridian.entityengine;

import org.junit.jupiter.api.Test;
import org.springframework.boot.context.properties.bind.Binder;
import org.springframework.boot.env.YamlPropertySourceLoader;
import org.springframework.core.env.PropertySource;
import org.springframework.core.env.StandardEnvironment;
import org.springframework.core.io.FileSystemResource;

import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;

/** FR-3.3: the producer interceptor.classes property must bind as a flat Kafka producer config key. */
class KafkaProducerInterceptorPropertyTest {

    @Test
    @SuppressWarnings("unchecked")
    void interceptorClassesBindsAsFlatKey() throws Exception {
        StandardEnvironment env = new StandardEnvironment();
        for (PropertySource<?> ps : new YamlPropertySourceLoader()
                .load("app", new FileSystemResource("src/main/resources/application.yml"))) {
            env.getPropertySources().addLast(ps);
        }
        Map<String, Object> props = Binder.get(env)
                .bind("spring.kafka.producer.properties", Map.class).orElse(Map.of());
        assertEquals("com.meridian.industry.IndustryProducerInterceptor",
                props.get("interceptor.classes"),
                "producer properties bound as: " + props.keySet());
    }
}
