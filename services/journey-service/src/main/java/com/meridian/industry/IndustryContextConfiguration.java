// GENERATED from libs/industry-context/java/src/main/java/com/meridian/industry/IndustryContextConfiguration.java -- edit there, then run scripts/sync-industry-context.sh
package com.meridian.industry;

import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.client.ClientHttpRequestInterceptor;
import org.springframework.web.client.RestTemplate;

/**
 * Wires the industry context into a Spring Boot service (Phase 2, FR-3):
 *
 * <ul>
 *   <li>{@link IndustryContextFilter} — inbound HTTP header → ThreadLocal +
 *       MDC ({@code meridian.industry}), so every log line for a request
 *       carries it (LogstashEncoder emits MDC).</li>
 *   <li>A {@link BeanPostProcessor} that attaches an outbound interceptor to
 *       every {@link RestTemplate}, forwarding the header on service-to-service
 *       calls (FR-3.3).</li>
 * </ul>
 *
 * <p>Kafka listener container factories restore the context from message headers
 * with {@link IndustryConsumerRecordInterceptor}, wired where each service defines
 * its factory (only the services with spring-kafka carry that class).
 *
 * <p>Enable with {@code @Import(IndustryContextConfiguration.class)} on the
 * application class, the same way the fault agent is enabled. The Kafka
 * producer side is enabled with the {@code interceptor.classes} producer
 * property in each service's application.yml.
 */
@Configuration(proxyBeanMethods = false)
public class IndustryContextConfiguration {

    /**
     * Publishes the install-time default industry into the context lib, so background
     * threads (schedulers, generators) that carry no request header still scope to the
     * install's industry (FR-5.3). The {@code industry.id} property is set in each
     * service's application.yml as {@code ${INDUSTRY_ID:city}} — Helm injects the
     * INDUSTRY_ID env var from .Values.industry.id, and Spring's relaxed binding also
     * resolves the env var directly.
     */
    @org.springframework.beans.factory.annotation.Value("${industry.id:}")
    private String configuredDefaultIndustry;

    @jakarta.annotation.PostConstruct
    void publishConfiguredDefault() {
        IndustryContext.setConfiguredDefault(configuredDefaultIndustry);
    }

    @Bean
    public IndustryContextFilter industryContextFilter() {
        return new IndustryContextFilter();
    }

    /** Adds the industry header to every RestTemplate's outbound requests. */
    @Bean
    public static IndustryRestTemplatePostProcessor industryRestTemplatePostProcessor() {
        return new IndustryRestTemplatePostProcessor();
    }

    public static class IndustryRestTemplatePostProcessor implements BeanPostProcessor {

        private final ClientHttpRequestInterceptor interceptor =
                new IndustryHeaderRestTemplateInterceptor();

        @Override
        public Object postProcessAfterInitialization(Object bean, String beanName) {
            if (bean instanceof RestTemplate restTemplate) {
                boolean already = restTemplate.getInterceptors().stream()
                        .anyMatch(i -> i instanceof IndustryHeaderRestTemplateInterceptor);
                if (!already) {
                    restTemplate.getInterceptors().add(interceptor);
                }
            }
            return bean;
        }
    }

    /** Forwards {@code X-Meridian-Industry} from the request context. */
    public static class IndustryHeaderRestTemplateInterceptor implements ClientHttpRequestInterceptor {

        @Override
        public org.springframework.http.client.ClientHttpResponse intercept(
                org.springframework.http.HttpRequest request, byte[] body,
                org.springframework.http.client.ClientHttpRequestExecution execution)
                throws java.io.IOException {
            String industry = IndustryContext.current();
            if (industry != null && request.getHeaders().getFirst(IndustryContext.HEADER) == null) {
                request.getHeaders().set(IndustryContext.HEADER, industry);
            }
            return execution.execute(request, body);
        }
    }
}