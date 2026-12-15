package com.meridian.routing;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.meridian.industry.IndustryConfigFeed;
import com.meridian.industry.IndustryContext;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.Set;

import static org.junit.jupiter.api.Assertions.*;

/**
 * FR-4.3/4.4/4.6 + AC-6: routing-service consumes the demo-config feed; the
 * routing map resolves per request industry with the env/built-in fallback.
 */
class RoutingIndustryFeedTest {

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

    private static String row(String industryId, String status, String routingJson) {
        return """
                {"industry_id": "%s", "is_default": false, "status": "%s", "config": {"routing": %s}}
                """.formatted(industryId, status, routingJson);
    }

    private static RoutingIndustryFeed feedWith(StubFeed stub) {
        RoutingIndustryFeed feed = new RoutingIndustryFeed();
        ReflectionTestUtils.setField(feed, "demoControlUrl", "");
        ReflectionTestUtils.setField(feed, "installIndustryId", "city");
        feed.load();
        ReflectionTestUtils.setField(feed, "feed", stub);
        return feed;
    }

    @Test
    void feedSyncServesPerIndustryRoutingAndDropsRemovals() {
        StubFeed stub = new StubFeed();
        RoutingIndustryFeed feed = feedWith(stub);
        assertTrue(feed.loadedIndustries().isEmpty(), "no feed page yet: nothing loaded");
        assertTrue(feed.routingFor("ship").isEmpty());

        stub.publish(feedPage(1,
                row("ship", "active", """
                    {"Cargo Tracking": "Visibility Desk", "demurrage": "D&D Billing"}"""),
                row("city", "active", "{}")));
        feed.syncFromFeed();
        assertEquals(Set.of("ship", "city"), feed.loadedIndustries());
        assertEquals("Visibility Desk", feed.routingFor("ship").get("cargo tracking"),
                "keys are lowercased for case-insensitive lookup");
        assertTrue(feed.routingFor("city").isEmpty(), "an industry without a routing map falls back");

        stub.publish(feedPage(2,
                row("ship", "removing", """
                    {"cargo tracking": "Visibility Desk"}"""),
                row("city", "active", "{}")));
        feed.syncFromFeed();
        assertFalse(feed.loadedIndustries().contains("ship"), "a removing industry stops being served (AC-6)");
        assertTrue(feed.routingFor("ship").isEmpty());
    }

    @Test
    void engineResolvesTheRequestIndustryWithEnvFallback() {
        StubFeed stub = new StubFeed();
        RoutingIndustryFeed feed = feedWith(stub);
        // Env override present (the pre-Phase-2 single-industry behaviour).
        RoutingEngine engine = new RoutingEngine(
                "{\"permits\": \"Env Permits Office\"}", "General Services", feed);

        IndustryContext.set("unknown-industry");
        assertEquals("Env Permits Office", engine.assignDepartment("permits"),
                "no feed map for the industry: env/built-in fallback");

        stub.publish(feedPage(1, row("ship", "active", """
            {"permits": "Shipping Permits Office"}""")));
        feed.syncFromFeed();

        IndustryContext.set("ship");
        assertEquals("Shipping Permits Office", engine.assignDepartment("permits"),
                "the request industry's routing map wins");
        assertEquals("Shipping Permits Office", engine.assignDepartment("PERMITS"),
                "category lookup is case-insensitive");
        assertEquals("General Services", engine.assignDepartment("nonexistent"),
                "unknown category falls to the default department");
        IndustryContext.set(null);
        assertEquals("Env Permits Office", engine.assignDepartment("permits"),
                "outside any industry context the fallback serves");
    }
}