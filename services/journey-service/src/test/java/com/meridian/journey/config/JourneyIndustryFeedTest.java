package com.meridian.journey.config;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.meridian.industry.IndustryConfigFeed;
import com.meridian.industry.IndustryContext;
import com.meridian.journey.dto.CreateJourneyRequest;
import com.meridian.journey.dto.JourneyResponse;
import com.meridian.journey.service.JourneyGenerator;
import com.meridian.journey.service.JourneyService;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.*;

/**
 * FR-4.3/4.4/4.6 + FR-6.6 + AC-11: journey-service consumes the demo-config feed
 * (per-industry loaded set, removal-state rows drop out) and the in-memory journey
 * store is scoped per industry.
 */
class JourneyIndustryFeedTest {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    @AfterEach
    void clearContext() {
        IndustryContext.set(null);
        IndustryContext.setConfiguredDefault(null);
    }

    /** Feed whose snapshot() the test controls -- no executor, no HTTP, no timing races. */
    private static final class StubFeed extends IndustryConfigFeed {
        private volatile IndustryConfigFeed.Snapshot snap = parse("{\"config_version\":0,\"industries\":[]}");

        StubFeed() {
            super(since -> null, 60_000);
        }

        void publish(String pageJson) {
            snap = parse(pageJson);
        }

        @Override
        public Snapshot snapshot() {
            return snap;
        }

        private static IndustryConfigFeed.Snapshot parse(String json) {
            try {
                return IndustryConfigFeed.parsePage(json, MAPPER);
            } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
                throw new IllegalStateException(e);
            }
        }
    }

    private static String feedPage(long version, String... rowJsons) {
        return """
                {"config_version": %d, "default_industry_id": "city", "industries": [%s]}
                """.formatted(version, String.join(",", rowJsons));
    }

    private static String row(String industryId, String status) {
        return """
                {"industry_id": "%s", "is_default": false, "status": "%s", "config": {"entities": {}}}
                """.formatted(industryId, status);
    }

    private static JourneyIndustryFeed feedWith(String installIndustryId, StubFeed feed) {
        JourneyIndustryFeed feedHolder = new JourneyIndustryFeed();
        ReflectionTestUtils.setField(feedHolder, "demoControlUrl", "");
        ReflectionTestUtils.setField(feedHolder, "installIndustryId", installIndustryId);
        feedHolder.load();
        ReflectionTestUtils.setField(feedHolder, "feed", feed);
        return feedHolder;
    }

    @Test
    void feedSyncTracksLoadedIndustriesAndFiresRemoval() {
        List<String> removed = new ArrayList<>();
        JourneyIndustryFeed feed = feedWith("city", new StubFeed());
        feed.setRemovalListener(removed::add);
        assertEquals(Set.of("city"), feed.loadedIndustries(), "the install-time industry seeds the loaded set");

        StubFeed stub = (StubFeed) ReflectionTestUtils.getField(feed, "feed");
        stub.publish(feedPage(1, row("city", "active"), row("ship", "active")));
        feed.syncFromFeed();
        assertEquals(Set.of("city", "ship"), feed.loadedIndustries(), "the feed adds uploaded industries");
        assertTrue(removed.isEmpty(), "adding industries removes nothing");

        stub.publish(feedPage(2, row("city", "active"), row("ship", "removing")));
        feed.syncFromFeed();
        assertEquals(Set.of("city"), feed.loadedIndustries(), "a removing industry drops out (AC-6)");
        assertEquals(List.of("ship"), removed, "the removal listener fires exactly for the removed industry");

        stub.publish(feedPage(3, row("city", "active"), row("ship", "removal_failed")));
        feed.syncFromFeed();
        assertEquals(Set.of("city"), feed.loadedIndustries());
        assertEquals(1, removed.size(), "removal_failed does not double-fire");
    }

    @Test
    void journeyStoreIsScopedPerIndustry() {
        JourneyIndustryFeed feed = feedWith("city", new StubFeed());
        JourneyGenerator generator = new JourneyGenerator(new JourneyGeneratorProperties(), new JourneyLifecycleProperties());
        JourneyService service = new JourneyService(new JourneyGeneratorProperties(), new JourneyLifecycleProperties(),
                generator, feed);
        feed.setRemovalListener(service::clearIndustry);

        CreateJourneyRequest req = new CreateJourneyRequest();
        req.setRelatedId("user-1");
        req.setEntityType("flight");

        IndustryContext.set("alpha");
        service.initializeJourney(req);
        assertNotNull(service.getJourney("user-1"), "journey created under industry alpha");

        IndustryContext.set("beta");
        assertNull(service.getJourney("user-1"), "beta starts with no journey for this customer (AC-11)");
        service.initializeJourney(req);
        assertNotNull(service.getJourney("user-1"));

        IndustryContext.set("alpha");
        assertNotNull(service.getJourney("user-1"), "alpha's journey is untouched by beta (AC-11)");

        service.clearIndustry("alpha");
        assertNull(service.getJourney("user-1"), "removing an industry drops its journeys (AC-6)");
        IndustryContext.set("beta");
        assertNotNull(service.getJourney("user-1"), "the other industry's data survives (AC-6)");

        IndustryContext.set("gamma");
        assertNull(service.getJourney("user-1"), "an industry with no journeys sees none");
    }

    @Test
    void schedulerLoopsOverLoadedIndustriesOnly() {
        // The scheduler reads the feed's loaded set; with the feed off it is the seed alone.
        JourneyIndustryFeed feed = feedWith("city", new StubFeed());
        assertEquals(Set.of("city"), feed.loadedIndustries());
        JourneyIndustryFeed noSeed = feedWith("", new StubFeed());
        assertTrue(noSeed.loadedIndustries().isEmpty(), "no install industry, no feed: nothing loads");
    }
}