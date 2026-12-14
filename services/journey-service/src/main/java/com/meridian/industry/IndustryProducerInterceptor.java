// GENERATED from libs/industry-context/java/src/main/java/com/meridian/industry/IndustryProducerInterceptor.java -- edit there, then run scripts/sync-industry-context.sh
package com.meridian.industry;

import org.apache.kafka.clients.producer.Producer;
import org.apache.kafka.clients.producer.ProducerInterceptor;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.clients.producer.RecordMetadata;

import java.nio.charset.StandardCharsets;
import java.util.Map;

/**
 * Adds the {@code X-Meridian-Industry} header to every Kafka produce while an
 * industry is in context (FR-3.3). Consumers restore it with
 * {@link IndustryConsumerRecordInterceptor} before the listener does any
 * work.
 */
public class IndustryProducerInterceptor implements ProducerInterceptor<String, Object> {

    @Override
    public ProducerRecord<String, Object> onSend(ProducerRecord<String, Object> record) {
        String industry = IndustryContext.current();
        if (industry != null) {
            record.headers().add(IndustryContext.HEADER.toLowerCase(),
                    industry.getBytes(StandardCharsets.UTF_8));
        }
        return record;
    }

    @Override
    public void onAcknowledgement(RecordMetadata metadata, Exception exception) {
        // no-op
    }

    @Override
    public void close() {
        // no-op
    }

    @Override
    public void configure(Map<String, ?> configs) {
        // no-op
    }
}