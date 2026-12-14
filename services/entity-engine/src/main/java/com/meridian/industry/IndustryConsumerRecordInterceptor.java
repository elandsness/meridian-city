// GENERATED from libs/industry-context/java/src/main/java/com/meridian/industry/IndustryConsumerRecordInterceptor.java -- edit there, then run scripts/sync-industry-context.sh
package com.meridian.industry;

import org.apache.kafka.clients.consumer.Consumer;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.common.header.Header;
import org.springframework.kafka.listener.RecordInterceptor;

import java.nio.charset.StandardCharsets;

/**
 * Restores the industry from Kafka message headers into the request context
 * before the listener does any work (FR-3.3). The context is cleared in
 * {@link #afterRecord} so the consumer thread never carries a stale industry.
 *
 * <p>Generic over the listener's key/value types so any container factory
 * ({@code <String, Object>}, {@code <String, String>}, ...) can use it:
 * {@code factory.setRecordInterceptor(new IndustryConsumerRecordInterceptor<>());}
 */
public class IndustryConsumerRecordInterceptor<K, V> implements RecordInterceptor<K, V> {

    private static final String HEADER = IndustryContext.HEADER.toLowerCase();

    @Override
    public ConsumerRecord<K, V> intercept(ConsumerRecord<K, V> record,
                                          Consumer<K, V> consumer) {
        String industry = null;
        for (Header header : record.headers().headers(HEADER)) {
            industry = IndustryContext.fromHeaderValue(
                    new String(header.value(), StandardCharsets.UTF_8));
            break;
        }
        IndustryContext.set(industry);
        return record;
    }

    @Override
    public void afterRecord(ConsumerRecord<K, V> record, Consumer<K, V> consumer) {
        IndustryContext.set(null);
    }
}