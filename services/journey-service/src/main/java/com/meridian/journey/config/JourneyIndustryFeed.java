package com.meridian.journey.config;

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

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;

/**
 * FR-4.3/4.4/4.6 + FR-6.6: journey-service consumes demo-control's industry feed.
 *
 * <p>The mounted/installed industry (industry.id yml &lt;- INDUSTRY_ID env) seeds the
 * loaded set at boot; the feed (polled every 10 s) then owns it: each loaded industry
 * contributes its journeys, rows in a removal state drop out within one poll (AC-6),
 * and a feed outage keeps the last good set (FR-4.6). The in-memory journey store is
 * scoped per industry, so one customer under two industries sees only that industry's
 * journeys (AC-11).
 */
@Component
public class JourneyIndustryFeed {
    private static final Logger log = LoggerFactory.getLogger(JourneyIndustryFeed.class);

    @Value("${journey.demo-control-url:}")
    private String demoControlUrl;

    /** The install-time industry (industry.id yml <- INDUSTRY_ID env): seeds the loaded set. */
    @Value("${industry.id:}")
    private String installIndustryId;

    /** The industries journey-service currently serves (scheduler loop order, store scoping). */
    private volatile Set<String> loadedIndustries = Set.of();
    private volatile long feedVersion = -1;
    /**
     * R3: per-industry journey stages -- industry -> (entity type -> ordered
     * stage display names), extracted from each feed row's entity state machine
     * ({@code entities.<type>.sequence}/{@code .states}). Empty until the feed
     * provides a config; the generator falls back to its generic default.
     */
    private volatile Map<String, Map<String, List<String>>> stagesByIndustry = Map.of();
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private IndustryConfigFeed feed;
    private volatile Consumer<String> removalListener = id -> { };

    @PostConstruct
    void load() {
        String install = installIndustryId == null ? "" : installIndustryId.trim();
        loadedIndustries = install.isEmpty() ? Set.of() : Set.of(install);
        String url = demoControlUrl == null ? "" : demoControlUrl.trim();
        if (!url.isEmpty()) {
            feed = new IndustryConfigFeed(
                    IndustryConfigFeed.httpFetcher(url.replaceAll("/+$", "") + "/internal/industries", new ObjectMapper()));
            feed.start();
            log.info("journey industry feed polling {}/internal/industries every 10 s", url);
        } else {
            log.warn("journey.demo-control-url unset -- install-time industry '{}' only (feed mode off)", install);
        }
    }

    @PreDestroy
    void closeFeed() {
        if (feed != null) {
            feed.close();
        }
    }

    /**
     * Mirror the feed into the loaded set whenever its version changed (FR-4.4).
     * Removal-state rows drop out, and industries that disappear from the feed fire
     * the removal listener so the store can purge their in-memory journeys (FR-6.6).
     */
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
            return; // demo-control has no configs yet (or is unreachable): keep the seed
        }
        Set<String> fresh = new LinkedHashSet<>();
        Map<String, Map<String, List<String>>> stages = new HashMap<>();
        for (IndustryConfigFeed.Entry entry : snap.industries().values()) {
            if (!isRemovalState(entry.status())) {
                fresh.add(entry.industryId());
                Map<String, List<String>> byType = stagesOfConfig(entry.config());
                if (!byType.isEmpty()) stages.put(entry.industryId(), byType);
            }
        }
        Set<String> previous = loadedIndustries;
        loadedIndustries = Collections.unmodifiableSet(fresh);
        stagesByIndustry = Collections.unmodifiableMap(stages);
        for (String gone : previous) {
            if (!fresh.contains(gone)) {
                log.info("industry '{}' left the feed -- dropping its journeys", gone);
                removalListener.accept(gone);
            }
        }
        log.info("journey industry feed synced: version {} -- industries {}", snap.version(), loadedIndustries);
    }

    private static boolean isRemovalState(String status) {
        return "removing".equals(status) || "removal_failed".equals(status);
    }

    /**
     * R3: extract the journey stage names from one feed row's config --
     * {@code entities.<type>.sequence} gives the order, {@code .states.<key>.label}
     * the display name (falling back to the state key). A malformed config yields
     * an empty map: the generator then uses its generic default stages.
     */
    private static Map<String, List<String>> stagesOfConfig(String configJson) {
        if (configJson == null || configJson.isBlank()) return Map.of();
        try {
            JsonNode entities = MAPPER.readTree(configJson).path("entities");
            if (!entities.isObject()) return Map.of();
            Map<String, List<String>> byType = new LinkedHashMap<>();
            Iterator<Map.Entry<String, JsonNode>> fields = entities.fields();
            while (fields.hasNext()) {
                Map.Entry<String, JsonNode> field = fields.next();
                List<String> names = stageNamesOf(field.getValue());
                if (!names.isEmpty()) byType.put(field.getKey(), names);
            }
            return byType;
        } catch (Exception err) {
            log.warn("could not extract journey stages from an industry config: {}", String.valueOf(err.getMessage()));
            return Map.of();
        }
    }

    private static List<String> stageNamesOf(JsonNode entityDef) {
        JsonNode states = entityDef.path("states");
        List<String> keys = new ArrayList<>();
        JsonNode sequence = entityDef.path("sequence");
        if (sequence.isArray() && !sequence.isEmpty()) {
            for (JsonNode name : sequence) keys.add(name.asText());
        } else if (states.isObject()) {
            Iterator<String> names = states.fieldNames();
            while (names.hasNext()) keys.add(names.next());
        }
        List<String> out = new ArrayList<>(keys.size());
        for (String key : keys) {
            JsonNode label = states.path(key).path("label");
            out.add(label.isTextual() && !label.asText().isBlank() ? label.asText() : key);
        }
        return out;
    }

    /** The industries currently served (empty until the feed or the seed provides one). */
    public Set<String> loadedIndustries() {
        return loadedIndustries;
    }

    /**
     * R3: per-industry journey stage display names for an entity type -- empty
     * when the feed has no config for the industry (the generator falls back to
     * its generic default stages).
     */
    public List<String> stageNamesFor(String industryId, String entityType) {
        if (industryId == null || entityType == null) return List.of();
        Map<String, List<String>> byType = stagesByIndustry.get(industryId);
        return byType == null ? List.of() : byType.getOrDefault(entityType, List.of());
    }

    /** Called with each industry id that leaves the loaded set (removal, FR-6.6). */
    public void setRemovalListener(Consumer<String> listener) {
        this.removalListener = listener == null ? id -> { } : listener;
    }
}