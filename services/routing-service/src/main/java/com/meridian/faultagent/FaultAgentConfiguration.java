// GENERATED from libs/fault-agent/java/src/main/java/com/meridian/faultagent/FaultAgentConfiguration.java -- edit there, then run scripts/sync-fault-agent.sh
package com.meridian.faultagent;

import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.Environment;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

import javax.sql.DataSource;

/**
 * Wires the uniform fault agent into a Spring MVC service. Enable it with
 * {@code @Import(FaultAgentConfiguration.class)} on the application class.
 *
 * <p>Service name: {@code FAULT_AGENT_SERVICE_NAME}, else {@code OTEL_SERVICE_NAME},
 * else {@code spring.application.name}.
 */
@Configuration(proxyBeanMethods = false)
public class FaultAgentConfiguration {

    @Bean
    public FaultRegistry faultRegistry(Environment env, ObjectProvider<FaultSpecHandler> handlers) {
        String name = firstNonBlank(env.getProperty("FAULT_AGENT_SERVICE_NAME"),
                env.getProperty("OTEL_SERVICE_NAME"), env.getProperty("spring.application.name"), "unknown-service");
        FaultRegistry registry = new FaultRegistry(name);
        handlers.orderedStream().forEach(registry::addHandler);
        return registry;
    }

    @Bean(destroyMethod = "stop")
    public MemoryLeakSimulator faultAgentTicker(FaultRegistry registry) {
        return new MemoryLeakSimulator(registry);
    }

    @Bean
    public FaultAgentController faultAgentController(FaultRegistry registry, MemoryLeakSimulator ticker) {
        return new FaultAgentController(registry, ticker);
    }

    @Bean
    public FaultInjectionFilter faultInjectionFilter(FaultRegistry registry) {
        return new FaultInjectionFilter(registry);
    }

    @Bean
    public WebMvcConfigurer faultInjectionWebMvcConfigurer(FaultRegistry registry) {
        return new WebMvcConfigurer() {
            @Override
            public void addInterceptors(InterceptorRegistry interceptors) {
                interceptors.addInterceptor(new FaultInjectionInterceptor(registry));
            }
        };
    }

    /** Wraps every DataSource bean so db_error / db_unavailable can act on real DB calls. */
    @Bean
    public static BeanPostProcessor faultInjectingDataSourcePostProcessor(ObjectProvider<FaultRegistry> registry) {
        return new DataSourceWrapping(registry);
    }

    static final class DataSourceWrapping implements BeanPostProcessor {
        private final ObjectProvider<FaultRegistry> registry;
        private volatile FaultRegistry resolved;

        DataSourceWrapping(ObjectProvider<FaultRegistry> registry) {
            this.registry = registry;
        }

        /** Resolved lazily on first DB use (never during DataSource creation), then cached. */
        private FaultRegistry registry() {
            FaultRegistry r = resolved;
            if (r == null) {
                r = registry.getIfAvailable();
                resolved = r;
            }
            return r;
        }

        @Override
        public Object postProcessAfterInitialization(Object bean, String beanName) {
            if (bean instanceof DataSource ds && !(bean instanceof FaultInjectingDataSource)) {
                return new FaultInjectingDataSource(ds, this::registry);
            }
            return bean;
        }
    }

    private static String firstNonBlank(String... values) {
        for (String v : values) if (v != null && !v.isBlank()) return v;
        return null;
    }
}
