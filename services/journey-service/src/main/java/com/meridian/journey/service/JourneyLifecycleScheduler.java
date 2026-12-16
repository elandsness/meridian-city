package com.meridian.journey.service;

import com.meridian.industry.IndustryContext;
import com.meridian.journey.config.JourneyIndustryFeed;
import com.meridian.journey.config.JourneyLifecycleProperties;
import com.meridian.journey.dto.Journey;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import java.time.OffsetDateTime;
import java.util.Map;

@Service
public class JourneyLifecycleScheduler {
    private static final Logger log = LoggerFactory.getLogger(JourneyLifecycleScheduler.class);

    private final JourneyService journeyService;
    private final JourneyLifecycleProperties props;
    private final JourneyIndustryFeed industryFeed;

    public JourneyLifecycleScheduler(JourneyService journeyService, JourneyLifecycleProperties props,
                                     JourneyIndustryFeed industryFeed) {
        this.journeyService = journeyService;
        this.props = props;
        this.industryFeed = industryFeed;
    }

    @Scheduled(fixedDelay = 10000)
    public void tick() {
        if (!props.isEnabled()) return;

        // FR-6.1/6.2: one loop per loaded industry, each pinned to that industry's
        // context, so the transitions, logs and Kafka messages they produce are tagged.
        for (String industry : industryFeed.loadedIndustries()) {
            IndustryContext.run(industry, () -> tickIndustry(industry));
        }
    }

    private void tickIndustry(String industry) {
        Map<String, Journey> journeys = journeyService.getActiveJourneysFor(industry);
        log.debug("Ticking journeys for industry {}. Active count: {}", industry, journeys.size());

        journeys.forEach((id, journey) -> {
            String currentStatus = journey.getStatus();
            String nextStatus = props.getNextStatus(currentStatus);
            
            if (nextStatus != null) {
                double progress = props.progressFor(nextStatus);
                journey.setProgress(progress);
                journey.setStatus(nextStatus);
                journey.setUpdatedAt(OffsetDateTime.now());
                log.info("Journey {} transitioned: {} -> {}", id, currentStatus, nextStatus);
            } else {
                journeyService.endJourney(id);
            }
        });
    }
}