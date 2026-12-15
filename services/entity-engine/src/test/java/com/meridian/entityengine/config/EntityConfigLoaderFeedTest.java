package com.meridian.entityengine.config;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.meridian.industry.IndustryConfigFeed;
import com.meridian.industry.IndustryContext;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.DefaultResourceLoader;
import org.springframework.test.util.ReflectionTestUtils;

import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

/**
 * FR-4.3/4.4/4.6: the entity-engine config loader consumes the demo-config feed --
 * per-industry definition maps, removal-state rows stop generation (FR-6.6/AC-6),
 * and a per-industry parse failure keeps that industry's last-good definitions.
 */
class EntityConfigLoaderFeedTest {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    @AfterEach
    void clearContext() {
        IndustryContext.set(null);
        IndustryContext.setConfiguredDefault(null);
    }

    // ---- helpers --------------------------------------------------------

    /** An entity config doc (flat {type: def} map, the mounted file's shape) with one customer and one ops type. */
    private static String twoTypes(String entityType) {
        return """
                {"%s_probe": {"domain": "customer", "states": {"queued": {"label": "Q"}}},
                 "%s_ticket": {"domain": "ops", "states": {"open": {"label": "O"}}}}
                """.formatted(entityType, entityType);
    }

    /** A feed page (demo-control GET /internal/industries contract) for the given rows. */
    private static String feedPage(long version, String... rowJsons) {
        return """
                {"config_version": %d, "default_industry_id": "city", "industries": [%s]}
                """.formatted(version, String.join(",", rowJsons));
    }

    private static String row(String industryId, String status, String entitiesJson) {
        return """
                {"industry_id": "%s", "is_default": false, "status": "%s", "config": {"entities": %s}}
                """.formatted(industryId, status, entitiesJson);
    }

    /** A loader wired to a stub feed the test publishes pages into, deterministically. */
    private static EntityConfigLoader loaderWithStubFeed(EntityEngineProperties props, StubFeed feed) {
        EntityConfigLoader loader = new EntityConfigLoader(new DefaultResourceLoader(), props);
        ReflectionTestUtils.setField(loader, "feed", feed);
        return loader;
    }

    private static EntityEngineProperties props(String configPath, String serviceRole) {
        EntityEngineProperties props = new EntityEngineProperties();
        props.setConfigPath(configPath);
        props.setServiceRole(serviceRole);
        props.setDemoControlUrl("");
        return props;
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

    private static Path writeConfig(String json) throws Exception {
        Path dir = Files.createTempDirectory("entity-config-test");
        Path file = dir.resolve("entity-config.json");
        Files.writeString(file, json, StandardCharsets.UTF_8);
        file.toFile().deleteOnExit();
        return file;
    }

    // ---- tests ----------------------------------------------------------

    @Test
    void fileConfigSeedsInstallIndustryThenFeedAddsIndustries() throws Exception {
        Path cfg = writeConfig(twoTypes("city"));
        EntityEngineProperties props = props("file:" + cfg, "");
        EntityConfigLoader loader = new EntityConfigLoader(new DefaultResourceLoader(), props);
        ReflectionTestUtils.setField(loader, "installIndustryId", "city");
        loader.load();
        // Production wiring (IndustryContextConfiguration) makes the install-time
        // industry the configured default; the context-aware getters resolve through it.
        IndustryContext.setConfiguredDefault("city");

        assertEquals(java.util.Set.of("city"), loader.loadedIndustries(), "file config seeds the install-time industry");
        assertEquals(2, loader.getOwnedDefinitions().size(), "blank service role owns every type");
        assertTrue(loader.allFor("shipping").isEmpty(), "unknown industry resolves to an empty map");

        StubFeed feed = new StubFeed();
        ReflectionTestUtils.setField(loader, "feed", feed);
        feed.publish(feedPage(1,
                row("city", "active", twoTypes("city")),
                row("shipping", "active", twoTypes("ship"))));
        loader.syncFromFeed();

        assertEquals(java.util.Set.of("city", "shipping"), loader.loadedIndustries(),
                "the feed adds the newly uploaded industry (FR-4.3)");
        assertTrue(loader.ownedFor("shipping").containsKey("ship_probe"));
        assertTrue(loader.allFor("shipping").containsKey("ship_ticket"));
    }

    @Test
    void removalStateRowsStopGenerationWithinOnePoll() throws Exception {
        // AC-6: removing a config stops its generation -- a removing/removal_failed
        // feed row must leave the industry's definitions unreachable.
        Path cfg = writeConfig(twoTypes("city"));
        EntityEngineProperties props = props("file:" + cfg, "");
        EntityConfigLoader loader = new EntityConfigLoader(new DefaultResourceLoader(), props);
        ReflectionTestUtils.setField(loader, "installIndustryId", "city");
        loader.load();

        StubFeed feed = new StubFeed();
        ReflectionTestUtils.setField(loader, "feed", feed);
        feed.publish(feedPage(1, row("city", "active", twoTypes("city")), row("ship", "active", twoTypes("ship"))));
        loader.syncFromFeed();
        assertTrue(loader.loadedIndustries().contains("ship"));

        feed.publish(feedPage(2, row("city", "active", twoTypes("city")), row("ship", "removing", twoTypes("ship"))));
        loader.syncFromFeed();
        assertFalse(loader.loadedIndustries().contains("ship"), "a removing industry stops generating");
        assertTrue(loader.ownedFor("ship").isEmpty());

        feed.publish(feedPage(3, row("city", "active", twoTypes("city")), row("ship", "removal_failed", twoTypes("ship"))));
        loader.syncFromFeed();
        assertFalse(loader.loadedIndustries().contains("ship"), "removal_failed is not active either");
    }

    @Test
    void perIndustryParseFailureKeepsLastGoodDefinitions() throws Exception {
        Path cfg = writeConfig(twoTypes("city"));
        EntityEngineProperties props = props("file:" + cfg, "");
        EntityConfigLoader loader = new EntityConfigLoader(new DefaultResourceLoader(), props);
        ReflectionTestUtils.setField(loader, "installIndustryId", "city");
        loader.load();

        StubFeed feed = new StubFeed();
        ReflectionTestUtils.setField(loader, "feed", feed);
        feed.publish(feedPage(1, row("ship", "active", twoTypes("ship"))));
        loader.syncFromFeed();
        assertEquals(2, loader.ownedFor("ship").size());

        // Broken per-industry config (valid feed page, one industry's entities fail to
        // deserialize): that industry keeps its last-good defs; others unaffected.
        String brokenEntities = """
                {"ship_probe": ["not", "an", "object"]}
                """;
        feed.publish(feedPage(2, row("ship", "active", brokenEntities), row("city", "active", twoTypes("city"))));
        loader.syncFromFeed();
        assertEquals(2, loader.ownedFor("ship").size(), "a corrupt industry config keeps the last good one");

        // Validation failure (exception transition targeting a non-isError state) is rejected the same way.
        String badValidation = """
                {"bad": {"domain": "ops",
                  "states": {"a": {"label": "A"}, "b": {"label": "B"}},
                  "transitions": [{"from": "a", "to": "b", "exception": "gate"}]}}
                """;
        feed.publish(feedPage(3, row("ship", "active", badValidation), row("city", "active", twoTypes("city"))));
        loader.syncFromFeed();
        assertEquals(2, loader.ownedFor("ship").size(), "a validation-failing industry config keeps the last good one");
    }

    @Test
    void serviceRoleFiltersOwnedButNotAll() throws Exception {
        Path cfg = writeConfig(twoTypes("city"));
        EntityEngineProperties props = props("file:" + cfg, "ops");
        EntityConfigLoader loader = new EntityConfigLoader(new DefaultResourceLoader(), props);
        ReflectionTestUtils.setField(loader, "installIndustryId", "city");
        loader.load();

        StubFeed feed = new StubFeed();
        ReflectionTestUtils.setField(loader, "feed", feed);
        feed.publish(feedPage(1, row("ship", "active", twoTypes("ship"))));
        loader.syncFromFeed();

        Map<String, EntityDefinition> owned = loader.ownedFor("ship");
        assertEquals(1, owned.size(), "the ops role owns only ops-domain types");
        assertTrue(owned.containsKey("ship_ticket"));
        assertEquals(2, loader.allFor("ship").size(), "allFor is unfiltered by role");
    }

    @Test
    void contextAwareGettersResolveTheRequestIndustry() throws Exception {
        Path cfg = writeConfig(twoTypes("city"));
        EntityEngineProperties props = props("file:" + cfg, "");
        EntityConfigLoader loader = new EntityConfigLoader(new DefaultResourceLoader(), props);
        ReflectionTestUtils.setField(loader, "installIndustryId", "city");
        loader.load();

        StubFeed feed = new StubFeed();
        ReflectionTestUtils.setField(loader, "feed", feed);
        feed.publish(feedPage(1, row("city", "active", twoTypes("city")), row("ship", "active", twoTypes("ship"))));
        loader.syncFromFeed();

        IndustryContext.set("ship");
        try {
            assertTrue(loader.getOwnedDefinitions().containsKey("ship_probe"),
                    "the context-aware getter resolves the request industry");
        } finally {
            IndustryContext.set(null);
        }
        IndustryContext.run("ship", () ->
                assertTrue(loader.getOwnedDefinitions().containsKey("ship_probe")));
        assertEquals(java.util.Set.of("city", "ship"), loader.loadedIndustries(),
                "loadedIndustries is the union across industries (scheduler loop order)");
    }

    @Test
    void demoControlUrlWiresTheRealHttpFeed() throws Exception {
        // FR-4.3 wiring: demo-control-url -> httpFetcher -> polled snapshot.
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        String page = feedPage(9, row("ship", "active", twoTypes("ship")));
        server.createContext("/internal/industries", exchange -> {
            byte[] body = page.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.start();
        try {
            Path cfg = writeConfig(twoTypes("city"));
            EntityEngineProperties props = props("file:" + cfg, "");
            props.setDemoControlUrl("http://127.0.0.1:" + server.getAddress().getPort());
            EntityConfigLoader loader = new EntityConfigLoader(new DefaultResourceLoader(), props);
            ReflectionTestUtils.setField(loader, "installIndustryId", "city");
            loader.load();

            IndustryConfigFeed feed = (IndustryConfigFeed) ReflectionTestUtils.getField(loader, "feed");
            assertNotNull(feed, "a demo-control-url starts the feed poller");
            long deadline = System.currentTimeMillis() + 5_000;
            while (feed.snapshot().version() < 9 && System.currentTimeMillis() < deadline) {
                Thread.sleep(25);
            }
            assertEquals(9, feed.snapshot().version(), "the poller fetches the feed page");
            loader.closeFeed();
        } finally {
            server.stop(0);
        }
    }
}