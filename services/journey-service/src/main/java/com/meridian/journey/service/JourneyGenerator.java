package com.meridian.journey.service;

import com.meridian.industry.IndustryContext;
import com.meridian.journey.config.JourneyGeneratorProperties;
import com.meridian.journey.config.JourneyIndustryFeed;
import com.meridian.journey.config.JourneyLifecycleProperties;
import com.meridian.journey.dto.*;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.time.OffsetDateTime;
import java.util.*;
import java.util.concurrent.ThreadLocalRandom;

@Service
public class JourneyGenerator {
    private static final Logger log = LoggerFactory.getLogger(JourneyGenerator.class);

    /** R3 fallback: the generic journey lifecycle, used when the feed has no config
     *  for the requesting industry (feed mode off) or the entity type is unknown. */
    private static final List<String> DEFAULT_STAGES =
            List.of("Initiated", "In-Transit", "Delayed", "Arriving", "Completed");

    private final JourneyGeneratorProperties generatorProps;
    private final JourneyLifecycleProperties lifecycleProps;
    private final JourneyIndustryFeed industryFeed;

    public JourneyGenerator(JourneyGeneratorProperties generatorProps, JourneyLifecycleProperties lifecycleProps,
                            JourneyIndustryFeed industryFeed) {
        this.generatorProps = generatorProps;
        this.lifecycleProps = lifecycleProps;
        this.industryFeed = industryFeed;
    }

    public Journey generate(String identityId, String entityType) {
        log.info("Generating journey for {} of type {}", identityId, entityType);
        
        // 1. Determine the entity type for this journey
        String type = (entityType != null) ? entityType : pickRandomEntityType();
        
        Journey journey = new Journey();
        journey.setId(UUID.randomUUID().toString());
        journey.setEntityType(type);
        journey.setRelatedId(identityId);
        journey.setName(type + " " + identityId);
        
        // 2. Resolve the initial state from config
        String initialStatus = "ACTIVE";
        if (generatorProps.getInitialStatuses() != null && generatorProps.getInitialStatuses().containsKey(type)) {
            initialStatus = generatorProps.getInitialStatuses().get(type);
        }
        journey.setState(initialStatus);
        journey.setStatus(initialStatus.toUpperCase());
        
        // 3. Resolve route and positions
        if (generatorProps.getRoutes() != null && !generatorProps.getRoutes().isEmpty()) {
            JourneyGeneratorProperties.RouteConfig route = generatorProps.getRoutes().get(
                ThreadLocalRandom.current().nextInt(generatorProps.getRoutes().size())
            );
            journey.setOrigin(route.getOrigin());
            journey.setDestination(route.getDestination());
            journey.setDirection(route.getOrigin() + " -> " + route.getDestination());
            journey.setX(route.getOriginX());
            journey.setY(route.getOriginY());
        } else {
            journey.setOrigin("Unknown");
            journey.setDestination("Unknown");
            journey.setDirection("Unknown");
            journey.setX(0.0);
            journey.setY(0.0);
        }

        journey.setProgress(0.0);
        journey.setCreatedAt(OffsetDateTime.now());
        journey.setUpdatedAt(OffsetDateTime.now());
        journey.setScheduledAt(OffsetDateTime.now().plusHours(1));

        // 4. Generate stages
        // R3: per-industry journey stages -- the requesting industry's own entity
        // state machine (entities.<type>.states, via the feed) when available;
        // the generic journey lifecycle remains the fallback.
        List<String> stageNames = resolveStageNames(type);
        List<JourneyStage> stages = new ArrayList<>(stageNames.size());
        for (int i = 0; i < stageNames.size(); i++) {
            double progress = stageNames.size() > 1 ? (double) i / (stageNames.size() - 1) : 0.0;
            stages.add(new JourneyStage(stageNames.get(i), i + 1, progress, null, null));
        }
        journey.setStages(stages);

        return journey;
    }

    /**
     * Stage display names for the journey's entity type: the industry's state
     * machine when the feed provides one, else the generic default. The industry
     * is the request context's (filter-set per request, feed-driven default in
     * background loops) -- the same key the journey store scopes by.
     */
    private List<String> resolveStageNames(String entityType) {
        String industry = IndustryContext.currentOrConfigured();
        if (industry != null && industryFeed != null) {
            List<String> names = industryFeed.stageNamesFor(industry, entityType);
            if (!names.isEmpty()) return names;
        }
        return DEFAULT_STAGES;
    }

    private String pickRandomEntityType() {
        String[] types = generatorProps.getEntityTypes();
        if (types == null || types.length == 0) {
            return lifecycleProps.getPrimaryJourneyEntityType();
        }
        return types[ThreadLocalRandom.current().nextInt(types.length)];
    }
}
