package com.meridian.journey.service;

import com.meridian.industry.IndustryContext;
import com.meridian.journey.config.JourneyGeneratorProperties;
import com.meridian.journey.config.JourneyIndustryFeed;
import com.meridian.journey.config.JourneyLifecycleProperties;
import com.meridian.journey.dto.JourneyResponse;
import com.meridian.journey.dto.CreateJourneyRequest;
import com.meridian.journey.dto.JourneyStage;
import com.meridian.journey.dto.Journey;
import jakarta.annotation.PostConstruct;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.util.*;
import java.util.concurrent.ConcurrentHashMap;

/**
 * In-memory journey store (FR-5.3/FR-6.6, AC-11).
 *
 * <p>Journeys are keyed by (industry, identity): one customer under two industries
 * sees only that industry's journey in each, and removing an industry drops its
 * journeys without touching the account or the other industry (AC-6/AC-11). The
 * industry comes from the request context ({@link IndustryContext#currentOrConfigured()}),
 * which the inbound filter sets from the X-Meridian-Industry header.
 */
@Service
public class JourneyService {
    private static final Logger log = LoggerFactory.getLogger(JourneyService.class);

    private final JourneyGeneratorProperties generatorProps;
    private final JourneyLifecycleProperties lifecycleProps;
    private final JourneyGenerator generator;
    private final JourneyIndustryFeed industryFeed;

    /** industry id -> (identity id -> journey). */
    private final Map<String, Map<String, com.meridian.journey.dto.Journey>> activeJourneysByIndustry =
            new ConcurrentHashMap<>();

    public JourneyService(JourneyGeneratorProperties generatorProps, JourneyLifecycleProperties lifecycleProps,
                          JourneyGenerator generator, JourneyIndustryFeed industryFeed) {
        this.generatorProps = generatorProps;
        this.lifecycleProps = lifecycleProps;
        this.generator = generator;
        this.industryFeed = industryFeed;
    }

    /** FR-6.6: an industry leaving the feed drops its in-memory journeys. */
    @PostConstruct
    void registerRemovalListener() {
        industryFeed.setRemovalListener(this::clearIndustry);
    }

    /** The FR-5.3 scoping key: request industry, falling back to the install-time default. */
    private static String industryKey() {
        String id = IndustryContext.currentOrConfigured();
        return id == null ? "" : id;
    }

    public void initializeJourney(CreateJourneyRequest request) {
        String industry = industryKey();
        String id = request.getIdentityId();
        Map<String, com.meridian.journey.dto.Journey> bucket =
                activeJourneysByIndustry.computeIfAbsent(industry, k -> new ConcurrentHashMap<>());
        if (bucket.containsKey(id)) {
            log.info("Journey already active for {} in industry {}. Skipping.", id, industry);
            return;
        }

        log.info("Initializing new journey for identity: {} (industry {})", id, industry);
        com.meridian.journey.dto.Journey journey = generator.generate(id, request.getEntityType());
        bucket.put(id, journey);
    }

    public JourneyResponse getJourney(String identityId) {
        com.meridian.journey.dto.Journey journey = activeJourneysByIndustry
                .getOrDefault(industryKey(), Map.of()).get(identityId);
        if (journey == null) {
            log.warn("No active journey found for identity: {}", identityId);
            return null;
        }
        return mapToResponse(journey);
    }

    public void updateJourneyProgress(String identityId, double progress) {
        com.meridian.journey.dto.Journey journey = activeJourneysByIndustry
                .getOrDefault(industryKey(), Map.of()).get(identityId);
        if (journey != null) {
            journey.setProgress(progress);
            log.debug("Updated progress for {}: {}", identityId, progress);
        }
    }

    public void endJourney(String identityId) {
        Map<String, com.meridian.journey.dto.Journey> bucket =
                activeJourneysByIndustry.getOrDefault(industryKey(), Map.of());
        com.meridian.journey.dto.Journey journey = bucket.remove(identityId);
        if (journey != null) {
            log.info("Ending journey for {}. Final state: {}", identityId, journey.getStatus());
        }
    }

    /** FR-6.6/AC-6: drop every journey of one industry (feed removal; identity-safe). */
    public void clearIndustry(String industryId) {
        Map<String, com.meridian.journey.dto.Journey> removed = activeJourneysByIndustry.remove(industryId);
        if (removed != null && !removed.isEmpty()) {
            log.info("Cleared {} journey(s) for removed industry '{}'", removed.size(), industryId);
        }
    }

    private JourneyResponse mapToResponse(com.meridian.journey.dto.Journey j) {
        return JourneyResponse.builder()
            .id(j.getId())
            .entityType(j.getEntityType())
            .name(j.getName())
            .relatedId(j.getRelatedId())
            .direction(j.getDirection())
            .origin(j.getOrigin())
            .destination(j.getDestination())
            .status(j.getStatus())
            .state(j.getState())
            .progress(j.getProgress())
            .position(JourneyResponse.Position.builder().x(j.getX()).y(j.getY()).build())
            .stages(mapStages(j.getStages()))
            .scheduledAt(j.getScheduledAt())
            .createdAt(j.getCreatedAt())
            .updatedAt(j.getUpdatedAt())
            .build();
    }

    private List<JourneyResponse.Stage> mapStages(List<JourneyStage> stages) {
        if (stages == null) return Collections.emptyList();
        List<JourneyResponse.Stage> respStages = new ArrayList<>();
        for (JourneyStage s : stages) {
            respStages.add(JourneyResponse.Stage.builder()
                .stageName(s.getStageName())
                .stageOrder(s.getStageOrder())
                .progress(s.getProgress())
                .enteredAt(s.getEnteredAt())
                .exitedAt(s.getExitedAt())
                .build());
        }
        return respStages;
    }

    /** The active journeys of one industry (scheduler loop; empty when none). */
    public Map<String, com.meridian.journey.dto.Journey> getActiveJourneysFor(String industryId) {
        return activeJourneysByIndustry.getOrDefault(industryId, Map.of());
    }
}