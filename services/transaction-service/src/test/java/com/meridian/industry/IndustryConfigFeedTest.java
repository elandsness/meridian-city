// GENERATED from libs/industry-context/java/src/test/java/com/meridian/industry/IndustryConfigFeedTest.java -- edit there, then run scripts/sync-industry-context.sh
package com.meridian.industry;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicLong;

import static org.junit.jupiter.api.Assertions.*;

/** FR-4.3/4.4/4.6: the feed client swaps snapshots on version change and never loses the last good one. */
class IndustryConfigFeedTest {

    private static final String PAGE = """
            {"config_version": 7, "default_industry_id": "city",
             "industries": [
               {"industry_id": "city", "is_default": true, "status": "active", "config": {"a": 1}},
               {"industry_id": "airport", "is_default": false, "status": "active", "config": {"a": 2}}
             ]}""";

    @AfterEach
    void clearStaticContext() {
        // pollOnce() now pushes the feed's default into the static IndustryContext
        // (root-cause family: the configured fallback follows the runtime default);
        // reset it so the mutation never leaks into other test classes in the JVM.
        IndustryContext.set(null);
        IndustryContext.setConfiguredDefault(null);
        org.slf4j.MDC.remove(IndustryContext.MDC_KEY);
    }

    @Test
    void parsePageReadsTheFeedContract() throws Exception {
        IndustryConfigFeed.Snapshot snap = IndustryConfigFeed.parsePage(PAGE, new ObjectMapper());
        assertEquals(7, snap.version());
        assertEquals("city", snap.defaultIndustryId());
        assertEquals(2, snap.industries().size());
        assertTrue(snap.entry("city").isDefault());
        assertNotNull(snap.configFor("airport"));
        assertNull(snap.configFor("nope"));
    }

    @Test
    void pollOnceFollowsTheFeedDefaultIndustry() {
        // Root-cause family (PR-201 review): the runtime default industry is
        // admin-changeable (the feed's default_industry_id); the configured
        // fallback -- what background threads and header-less kafka triggers
        // scope by -- must follow it, not the static install-time env value.
        IndustryContext.setConfiguredDefault("city"); // the install-time value
        AtomicLong calls = new AtomicLong();
        IndustryConfigFeed.Fetcher fetcher = since -> {
            long n = calls.incrementAndGet();
            if (n == 1) {
                return IndustryConfigFeed.parsePage("""
                        {"config_version": 3, "default_industry_id": "airport",
                         "industries": [{"industry_id": "airport", "is_default": true, "status": "active"}]}
                        """, new ObjectMapper());
            }
            if (n == 2) {
                return IndustryConfigFeed.parsePage("""
                        {"config_version": 4, "default_industry_id": null,
                         "industries": [{"industry_id": "airport", "is_default": false, "status": "active"}]}
                        """, new ObjectMapper());
            }
            return null; // unchanged
        };
        IndustryConfigFeed feed = new IndustryConfigFeed(fetcher, 1);
        feed.pollOnce();
        assertEquals("airport", IndustryContext.configuredDefault(),
                "the configured fallback follows the feed's runtime default");
        assertEquals("airport", IndustryContext.currentOrConfigured());
        feed.pollOnce();
        assertEquals("airport", IndustryContext.configuredDefault(),
                "a blank feed default never unscopes (keeps the last known default)");
        feed.close();
    }

    @Test
    void pollSwapsOnlyOnVersionChangeAndSurvivesFailures() {
        AtomicLong calls = new AtomicLong();
        AtomicLong servedPages = new AtomicLong();
        // First two polls fail (feed down), then one real page, then unchanged.
        IndustryConfigFeed.Fetcher fetcher = since -> {
            long n = calls.incrementAndGet();
            if (n <= 2) {
                throw new IllegalStateException("feed down");
            }
            if (servedPages.incrementAndGet() == 1) {
                return IndustryConfigFeed.parsePage(PAGE, new ObjectMapper());
            }
            return null; // unchanged
        };
        IndustryConfigFeed feed = new IndustryConfigFeed(fetcher, 1);
        feed.pollOnce();
        feed.pollOnce();
        assertEquals(0, feed.snapshot().version(), "failed polls keep the last good snapshot");
        feed.pollOnce();
        assertEquals(7, feed.snapshot().version(), "a changed version swaps the snapshot");
        assertEquals("airport", feed.snapshot().entry("airport").industryId());
        feed.pollOnce();
        assertEquals(7, feed.snapshot().version(), "unchanged polls do not churn");
        feed.close();
    }

    @Test
    void httpFetcherTreats304AsUnchangedAndParses200() throws Exception {
        AtomicLong hits = new AtomicLong();
        HttpServer server = HttpServer.create(new InetSocketAddress(0), 0);
        server.createContext("/internal/industries", ex -> {
            hits.incrementAndGet();
            String query = ex.getRequestURI().getQuery() == null ? "" : ex.getRequestURI().getQuery();
            boolean unchanged = query.contains("since_version=7");
            byte[] body = PAGE.getBytes(StandardCharsets.UTF_8);
            if (unchanged) {
                ex.sendResponseHeaders(304, -1);
            } else {
                ex.getResponseHeaders().add("Content-Type", "application/json");
                ex.sendResponseHeaders(200, body.length);
                ex.getResponseBody().write(body);
            }
            ex.close();
        });
        server.start();
        try {
            String url = "http://127.0.0.1:" + server.getAddress().getPort() + "/internal/industries";
            IndustryConfigFeed.Fetcher fetcher = IndustryConfigFeed.httpFetcher(url, new ObjectMapper());
            assertNull(fetcher.fetch(7), "304 maps to unchanged");
            IndustryConfigFeed.Snapshot snap = fetcher.fetch(0);
            assertNotNull(snap);
            assertEquals(7, snap.version());
            assertEquals(2, snap.industries().size());
        } finally {
            server.stop(0);
        }
    }
}