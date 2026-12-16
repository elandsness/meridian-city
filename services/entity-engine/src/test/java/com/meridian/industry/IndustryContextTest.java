// GENERATED from libs/industry-context/java/src/test/java/com/meridian/industry/IndustryContextTest.java -- edit there, then run scripts/sync-industry-context.sh
package com.meridian.industry;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.header.internals.RecordHeader;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.Collections;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Contract tests for the industry-context propagation lib (FR-3): the context
 * mirrors the MDC key {@code meridian.industry}, the producer interceptor adds
 * the header, and the consumer interceptor restores it.
 */
class IndustryContextTest {

    private static final String HEADER = IndustryContext.HEADER.toLowerCase();

    @AfterEach
    void clear() {
        IndustryContext.set(null);
        org.slf4j.MDC.remove(IndustryContext.MDC_KEY);
    }

    @Test
    void headerValuesAreTrimmedAndEmptiesAreNull() {
        assertNull(IndustryContext.fromHeaderValue(null));
        assertNull(IndustryContext.fromHeaderValue("   "));
        assertEquals("shipping", IndustryContext.fromHeaderValue(" shipping "));
    }

    @Test
    void contextMirrorsMdcAndNests() {
        IndustryContext.set("shipping");
        assertEquals("shipping", IndustryContext.current());
        assertEquals("shipping", org.slf4j.MDC.get(IndustryContext.MDC_KEY));

        IndustryContext.run("airport", () -> {
            assertEquals("airport", IndustryContext.current());
            IndustryContext.run("banking", () -> assertEquals("banking", IndustryContext.current()));
            assertEquals("airport", IndustryContext.current());
        });
        assertEquals("shipping", IndustryContext.current());
        IndustryContext.set(null);
        assertNull(IndustryContext.current());
        assertNull(org.slf4j.MDC.get(IndustryContext.MDC_KEY));
    }

    @Test
    void configuredDefaultFallsBackOutsideRequestContext() {
        assertNull(IndustryContext.currentOrConfigured());
        IndustryContext.setConfiguredDefault("city");
        assertEquals("city", IndustryContext.configuredDefault());
        assertEquals("city", IndustryContext.currentOrConfigured());
        IndustryContext.set("airport");
        assertEquals("airport", IndustryContext.currentOrConfigured());
        IndustryContext.set(null);
        assertEquals("city", IndustryContext.currentOrConfigured());
        IndustryContext.setConfiguredDefault(null);
        assertNull(IndustryContext.currentOrConfigured());
    }

    @Test
    void producerInterceptorAddsTheHeader() {
        IndustryContext.set("shipping");
        ProducerRecord<String, Object> record = new ProducerRecord<>("topic", "key", "value");
        new IndustryProducerInterceptor().onSend(record);
        var headers = record.headers().headers(HEADER);
        int count = 0;
        String value = null;
        for (var header : headers) {
            count++;
            value = new String(header.value(), StandardCharsets.UTF_8);
        }
        assertEquals(1, count);
        assertEquals("shipping", value);

        // No context -> no header.
        IndustryContext.set(null);
        ProducerRecord<String, Object> bare = new ProducerRecord<>("topic", "key", "value");
        new IndustryProducerInterceptor().onSend(bare);
        int bareCount = 0;
        for (var header : bare.headers().headers(HEADER)) {
            bareCount++;
        }
        assertEquals(0, bareCount);
    }

    @Test
    void consumerInterceptorRestoresTheContext() {
        ConsumerRecord<String, Object> record =
                new ConsumerRecord<>("topic", 0, 0L, "key", "value");
        record.headers().add(new RecordHeader(HEADER, "airport".getBytes(StandardCharsets.UTF_8)));

        var interceptor = new IndustryConsumerRecordInterceptor<String, Object>();
        interceptor.intercept(record, null);
        assertEquals("airport", IndustryContext.current());
        interceptor.afterRecord(record, null);
        assertNull(IndustryContext.current());
    }

    @Test
    void consumerInterceptorWithoutHeaderLeavesContextEmpty() {
        ConsumerRecord<String, Object> record =
                new ConsumerRecord<>("topic", 0, 0L, "key", "value");
        var interceptor = new IndustryConsumerRecordInterceptor<String, Object>();
        interceptor.intercept(record, null);
        assertNull(IndustryContext.current());
    }
}