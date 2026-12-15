package com.meridian.routing;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.meridian.industry.IndustryConfigFeed;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;

/**
 * FR-4.3/4.4/4.6 + FR-4.7: routing-service consumes demo-control's industry feed.
 *
 * <p>Each loaded industry may carry its own {@code routing} map (category ->
 * department) in its uploaded config; the engine resolves the routing map of the
 * request's industry at call time, falling back to the env/built-in map when the
 * industry has none or the feed is unreachable (FR-4.6). Removal-state rows drop
 * out within one poll, so a removed industry's routing stops being served (AC-6).
 */
@Component
public class RoutingIndustryFeed {
    private static final Logger log = LoggerFactory.getLogger(RoutingIndustryFeed.class);

    @Value("${demo-control-url:}")
    private String demoControlUrl;

    /** The install-time industry (industry.id yml <- INDUSTRY_ID env). */
    @Value("${industry.id:}")
    private String installIndustryId;

    /** industry id -> lowercased {category: department}, parsed once per feed version. */
    private volatile Map<String, Map<String, String>> routingByIndustry = Map.of();
    private volatile Set<String> loadedIndustries = Set.of();
    private volatile long feedVersion = -1;
    private IndustryConfigFeed feed;

    @PostConstruct
    void load() {
        String url = demoControlUrl == null ? "" : demoControlUrl.trim();
        if (!url.isEmpty()) {
            feed = new IndustryConfigFeed(
                    IndustryConfigFeed.httpFetcher(url.replaceAll("/+$", "") + "/internal/industries", new ObjectMapper()));
            feed.start();
            log.info("routing industry feed polling {}/internal/industries every 10 s", url);
        } else {
            log.warn("demo-control-url unset -- routing falls back to the env/built-in map (single industry)");
        }
    }

    @PreDestroy
    void closeFeed() {
        if (feed != null) {
            feed.close();
        }
    }

    /** Mirror the feed whenever its version changed (FR-4.4: one immutable snapshot per tick). */
    @Scheduled(fixedDelay = 10_000)
    void syncFromFeed() {
        if (feed == null) {
            return;
        }
        IndustryConfigFeed.Snapshot snap = feed.snapshot();
        if (snap.version() == feedVersion) {
            return;
        }
        feedVersion = snap.version();
        if (snap.version() <= 0 && snap.industries().isEmpty()) {
            return; // demo-control has no configs yet (or is unreachable): keep the last good
        }
        Map<String, Map<String, String>> routing = new LinkedHashMap<>();
        Set<String> industries = new LinkedHashSet<>();
        for (IndustryConfigFeed.Entry entry : snap.industries().values()) {
            if (isRemovalState(entry.status())) {
                continue; // FR-6.6/AC-6: a removed industry stops being served within one poll
            }
            industries.add(entry.industryId());
            Map<String, String> map = parseRouting(entry.config());
            if (!map.isEmpty()) {
                routing.put(entry.industryId(), Collections.unmodifiableMap(map));
            }
        }
        routingByIndustry = Collections.unmodifiableMap(routing);
        loadedIndustries = Collections.unmodifiableSet(industries);
        log.info("routing industry feed synced: version {} -- industries {}", snap.version(), loadedIndustries);
    }

    private static boolean isRemovalState(String status) {
        return "removing".equals(status) || "removal_failed".equals(status);
    }

    /** The industry's {category: department} map with lowercased keys; empty when it has none. */
    private static Map<String, String> parseRouting(String configJson) {
        if (configJson == null || configJson.isBlank()) {
            return Map.of();
        }
        try {
            JsonNode routing = new ObjectMapper().readTree(configJson).path("routing");
            if (!routing.isObject()) {
                return Map.of();
            }
            Map<String, String> out = new LinkedHashMap<>();
            Iterator<Map.Entry<String, JsonNode>> fields = routing.fields();
            while (fields.hasNext()) {
                Map.Entry<String, JsonNode> field = fields.next();
                if (field.getValue() != null && field.getValue().isTextual()) {
                    out.put(field.getKey().toLowerCase(), field.getValue().asText());
                }
            }
            return out;
        } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
            log.warn("industry routing config is not valid JSON -- ignored: {}", String.valueOf(e.getMessage()));
            return Map.of();
        }
    }

    /** The request industry's routing map; empty when the industry has none or is unknown. */
    public Map<String, String> routingFor(String industryId) {
        return industryId == null ? Map.of() : routingByIndustry.getOrDefault(industryId, Map.of());
    }

    /** The industries currently served (removal-state rows excluded). */
    public Set<String> loadedIndustries() {
        return loadedIndustries;
    }
}