// GENERATED from libs/industry-context/java/src/main/java/com/meridian/industry/IndustryConfigFeed.java -- edit there, then run scripts/sync-industry-context.sh
package com.meridian.industry;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * FR-4.3/FR-4.4/FR-4.6: the demo-config feed client. Polls demo-control-api's
 * internal industry feed (GET /internal/industries?since_version=) and swaps an
 * immutable {@link Snapshot} only when the version changed; consumers read their
 * config from the snapshot, never from the store's tables.
 *
 * <p>Plain Java on purpose (no Spring types): every service starts/stops the
 * poller from its own lifecycle, and unit tests inject a {@link Fetcher}.
 * A failed poll keeps the last good snapshot and retries on the next tick.
 */
public class IndustryConfigFeed implements AutoCloseable {

    /** One feed row: an industry's raw config JSON plus its store status. */
    public record Entry(String industryId, boolean isDefault, String status, String config) {
    }

    /** Immutable point-in-time view (FR-4.4): one snapshot per tick/request. */
    public static final class Snapshot {
        private final long version;
        private final String defaultIndustryId;
        private final Map<String, Entry> byId;

        Snapshot(long version, String defaultIndustryId, Map<String, Entry> byId) {
            this.version = version;
            this.defaultIndustryId = defaultIndustryId;
            this.byId = Collections.unmodifiableMap(new LinkedHashMap<>(byId));
        }

        public long version() {
            return version;
        }

        public String defaultIndustryId() {
            return defaultIndustryId;
        }

        public Map<String, Entry> industries() {
            return byId;
        }

        public Entry entry(String industryId) {
            return byId.get(industryId);
        }

        /** The industry's raw config JSON, or null when it is not loaded. */
        public String configFor(String industryId) {
            Entry e = byId.get(industryId);
            return e == null ? null : e.config();
        }
    }

    /** Transport seam: returns null on "unchanged" (304), else the fresh snapshot. */
    public interface Fetcher {
        Snapshot fetch(long sinceVersion) throws Exception;
    }

    private final Fetcher fetcher;
    private final long pollMillis;
    private final org.slf4j.Logger log = org.slf4j.LoggerFactory.getLogger(IndustryConfigFeed.class);
    private volatile Snapshot snapshot = new Snapshot(0, null, Map.of());
    private ScheduledExecutorService executor;

    public IndustryConfigFeed(Fetcher fetcher) {
        this(fetcher, 10_000);
    }

    public IndustryConfigFeed(Fetcher fetcher, long pollMillis) {
        this.fetcher = fetcher;
        this.pollMillis = pollMillis <= 0 ? 10_000 : pollMillis;
    }

    /** Begin polling on a daemon thread. Idempotent. */
    public synchronized void start() {
        if (executor != null) {
            return;
        }
        executor = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "industry-config-feed");
            t.setDaemon(true);
            return t;
        });
        executor.scheduleWithFixedDelay(this::pollOnce, 0, pollMillis, TimeUnit.MILLISECONDS);
    }

    /** One poll cycle. Never throws: failures keep the last good snapshot (FR-4.6). */
    void pollOnce() {
        try {
            Snapshot fresh = fetcher.fetch(snapshot.version());
            if (fresh != null && fresh.version() != snapshot.version()) {
                long previous = snapshot.version();
                snapshot = fresh;
                // Root-cause family (PR-201 review): the runtime default industry
                // is admin-changeable (the feed's default_industry_id), while the
                // install-time INDUSTRY_ID env is static. Follow the feed so the
                // configured fallback -- used by background threads and by kafka
                // triggers with no industry header -- tracks the runtime default.
                // A blank feed default keeps the current value (never unscope).
                String feedDefault = fresh.defaultIndustryId();
                if (feedDefault != null && !feedDefault.isBlank()) {
                    IndustryContext.setConfiguredDefault(feedDefault);
                }
                log.info("industry config feed: version {} -> {} ({} industries, default {})",
                        previous, fresh.version(), fresh.industries().size(), fresh.defaultIndustryId());
            }
        } catch (Exception e) {
            log.warn("industry config feed poll failed, keeping version {}: {}",
                    snapshot.version(), String.valueOf(e));
        }
    }

    public Snapshot snapshot() {
        return snapshot;
    }

    @Override
    public synchronized void close() {
        ScheduledExecutorService e = executor;
        executor = null;
        if (e != null) {
            e.shutdownNow();
        }
    }

    /**
     * The real transport: GET the feed, treat 304 as unchanged, parse the JSON
     * page into a {@link Snapshot}. The feed is in-cluster only (NetworkPolicy);
     * no auth beyond the network boundary, like every other internal endpoint.
     */
    public static Fetcher httpFetcher(String baseUrl, ObjectMapper mapper) {
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(5))
                .build();
        return sinceVersion -> {
            String url = baseUrl + (baseUrl.contains("?") ? "&" : "?") + "since_version=" + sinceVersion;
            HttpRequest req = HttpRequest.newBuilder(URI.create(url))
                    .timeout(Duration.ofSeconds(10))
                    .GET()
                    .build();
            HttpResponse<String> res = client.send(req, HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() == 304) {
                return null;
            }
            if (res.statusCode() != 200) {
                throw new IllegalStateException("industry feed HTTP " + res.statusCode());
            }
            return parsePage(res.body(), mapper);
        };
    }

    /** Parse the feed contract: {config_version, default_industry_id, industries:[...]}. */
    public static Snapshot parsePage(String body, ObjectMapper mapper) throws com.fasterxml.jackson.core.JsonProcessingException {
        JsonNode root = mapper.readTree(body);
        long version = root.path("config_version").asLong(0);
        String defaultIndustry = root.path("default_industry_id").isNull() ? null
                : root.path("default_industry_id").asText(null);
        Map<String, Entry> byId = new LinkedHashMap<>();
        for (JsonNode row : root.path("industries")) {
            String id = row.path("industry_id").asText("");
            if (id == null || id.isBlank()) {
                continue;
            }
            JsonNode config = row.path("config");
            String configJson = config.isTextual() ? config.asText()
                    : (config.isMissingNode() || config.isNull() ? null : config.toString());
            byId.put(id, new Entry(id, row.path("is_default").asBoolean(false),
                    row.path("status").asText(""), configJson));
        }
        return new Snapshot(version, defaultIndustry, byId);
    }
}