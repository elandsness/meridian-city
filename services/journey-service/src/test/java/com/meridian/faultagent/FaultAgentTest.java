// GENERATED from libs/fault-agent/java/src/test/java/com/meridian/faultagent/FaultAgentTest.java -- edit there, then run scripts/sync-fault-agent.sh
package com.meridian.faultagent;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockFilterChain;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

import javax.sql.DataSource;
import java.lang.reflect.Proxy;
import java.sql.*;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.*;

/** Canonical fault-agent tests -- synced into every Java service with the agent itself. */
class FaultAgentTest {

    private static FaultSpec spec(String id, String type, double rate, Map<String, Object> match, Map<String, Object> params) {
        return new FaultSpec(id, "f", type, rate, match, params);
    }

    @AfterEach
    void cleanup() {
        FaultContext.exit();
    }

    // ---------------- globs & matching ----------------

    @Test
    void globs_areAnchored_andSegmentAware() {
        assertTrue(PathGlob.matches("/api/v1/bills/**", "/api/v1/bills"));
        assertTrue(PathGlob.matches("/api/v1/bills/**", "/api/v1/bills/1/pay"));
        assertFalse(PathGlob.matches("/api/v1/bills/**", "/api/v1/billsx"));
        assertTrue(PathGlob.matches("/api/v1/*", "/api/v1/x"));
        assertFalse(PathGlob.matches("/api/v1/*", "/api/v1/x/y"));
        assertFalse(PathGlob.matches("/api/v1/*", "/zzz/api/v1/x"), "anchored at the start");
        assertFalse(PathGlob.matches("/api.v1", "/apixv1"), "dots are literal");
        assertTrue(PathGlob.matches("/**", "/anything/at/all"));
        assertTrue(PathGlob.matches(null, "/x"));
    }

    @Test
    void matcher_routeMethodEntityType_andBackgroundWork() {
        FaultContext req = FaultContext.enterRequest("/api/v1/entities/bill/42", "POST", FaultMatcher.entityTypeFromPath("/api/v1/entities/bill/42"));
        assertEquals("bill", req.entityType());
        assertTrue(FaultMatcher.applies(spec("a", "latency", 1, Map.of("route", "/api/v1/entities/**", "method", "post"), Map.of()), req));
        assertFalse(FaultMatcher.applies(spec("b", "latency", 1, Map.of("method", "GET"), Map.of()), req));
        assertTrue(FaultMatcher.applies(spec("c", "db_error", 1, Map.of("entity_type", "bill"), Map.of()), req));
        assertFalse(FaultMatcher.applies(spec("d", "db_error", 1, Map.of("entity_type", "cart"), Map.of()), req));
        FaultContext.exit();

        // Background unit of work: route-scoped specs never apply; entity_type does.
        FaultContext.runAs("bill", () -> {
            FaultContext bg = FaultContext.current();
            assertFalse(FaultMatcher.applies(spec("e", "db_error", 1, Map.of("route", "/**"), Map.of()), bg));
            assertTrue(FaultMatcher.applies(spec("f", "db_error", 1, Map.of("entity_type", "bill"), Map.of()), bg));
            assertTrue(FaultMatcher.applies(spec("g", "db_error", 1, Map.of(), Map.of()), bg));
        });
        assertNull(FaultContext.current());
    }

    @Test
    void rate_isRolledOncePerUnitOfWork() {
        FaultSpec half = spec("half", "db_error", 0.5, Map.of(), Map.of());
        int hits = 0;
        for (int i = 0; i < 2000; i++) {
            boolean first = FaultContext.runAs(null, () -> {
                boolean d = FaultMatcher.applies(half, FaultContext.current());
                for (int k = 0; k < 5; k++) assertEquals(d, FaultMatcher.applies(half, FaultContext.current()));
                return d;
            });
            if (first) hits++;
        }
        assertTrue(hits > 850 && hits < 1150, "~50% of units of work, got " + hits);
        assertFalse(FaultMatcher.applies(spec("zero", "latency", 0, Map.of(), Map.of()), null));
    }

    @Test
    void excludedPaths_areNeverFaulted() {
        assertTrue(FaultMatcher.isExcludedPath("/admin/faults"));
        assertTrue(FaultMatcher.isExcludedPath("/health"));
        assertTrue(FaultMatcher.isExcludedPath("/actuator/health"));
        assertFalse(FaultMatcher.isExcludedPath("/api/v1/x"));
    }

    // ---------------- registry ----------------

    static final class MutableClock extends Clock {
        Instant now = Instant.parse("2026-01-01T00:00:00Z");
        @Override public ZoneOffset getZone() { return ZoneOffset.UTC; }
        @Override public Clock withZone(java.time.ZoneId zone) { return this; }
        @Override public Instant instant() { return now; }
    }

    @Test
    void registry_replacesWholeSet_rejectsUnsupported_andExpiresWithLease() {
        MutableClock clock = new MutableClock();
        FaultRegistry r = new FaultRegistry("svc", clock);
        var result = r.replace(60, List.of(
                spec("ok", "latency", 1, Map.of(), Map.of()),
                spec("nope", "iot_anomaly", 1, Map.of(), Map.of())));
        assertEquals(List.of("ok"), result.applied());
        assertEquals("nope", result.rejected().get(0).get("id"));
        assertEquals(1, r.active().size());

        r.replace(60, List.of());
        assertTrue(r.active().isEmpty(), "full replacement");

        r.replace(60, List.of(spec("ok", "latency", 1, Map.of(), Map.of())));
        clock.now = clock.now.plusSeconds(61);
        assertTrue(r.active().isEmpty(), "lease lapsed");
        assertNull(r.leaseExpiresAt());
        assertTrue(r.expireIfLapsed());
    }

    @Test
    void registry_routesHandlerTypes_andAdvertisesCapabilities() {
        FaultRegistry r = new FaultRegistry("svc");
        AtomicReference<List<FaultSpec>> got = new AtomicReference<>();
        AtomicBoolean cleared = new AtomicBoolean();
        r.addHandler(new FaultSpecHandler() {
            public Set<String> types() { return Set.of("business_exception"); }
            public String validate(FaultSpec s) { return s.getParams().isEmpty() ? "needs params" : null; }
            public void apply(List<FaultSpec> specs, int lease) { got.set(specs); }
            public void clear() { cleared.set(true); }
        });
        r.markDatabaseAttached();
        assertTrue(r.capabilities().containsAll(List.of("latency", "http_error", "exception", "db_error", "db_unavailable", "memory_leak", "business_exception")));

        var res = r.replace(60, List.of(
                spec("b1", "business_exception", 0.3, Map.of(), Map.of("exceptions", "*")),
                spec("b2", "business_exception", 0.3, Map.of(), Map.of())));
        assertEquals(List.of("b1"), res.applied());
        assertEquals(1, got.get().size());
        r.clear();
        assertTrue(cleared.get());
    }

    // ---------------- HTTP filter ----------------

    private static MockHttpServletResponse run(FaultInjectionFilter filter, String method, String path) throws Exception {
        MockHttpServletRequest req = new MockHttpServletRequest(method, path);
        req.setRequestURI(path);
        MockHttpServletResponse res = new MockHttpServletResponse();
        filter.doFilter(req, res, new MockFilterChain());
        return res;
    }

    @Test
    void filter_httpError_usesConfiguredStatus_andJsonBody() throws Exception {
        FaultRegistry r = new FaultRegistry("svc");
        r.replace(60, List.of(spec("e", "http_error", 1, Map.of("route", "/api/**"), Map.of("status", 502, "message", "upstream down"))));
        FaultInjectionFilter filter = new FaultInjectionFilter(r);

        MockHttpServletResponse res = run(filter, "GET", "/api/v1/x");
        assertEquals(502, res.getStatus());
        assertTrue(res.getContentAsString().contains("\"fault_injected\":true"));
        assertTrue(res.getContentAsString().contains("upstream down"));

        assertEquals(200, run(filter, "GET", "/other").getStatus(), "route not matched");
        assertEquals(200, run(filter, "GET", "/admin/faults").getStatus(), "admin never faulted");
        assertNull(FaultContext.current(), "context closed after the request");
    }

    @Test
    void filter_latency_sleepsInsideTheRequest() throws Exception {
        FaultRegistry r = new FaultRegistry("svc");
        r.replace(60, List.of(spec("l", "latency", 1, Map.of(), Map.of("delay_ms", 150))));
        long t0 = System.nanoTime();
        assertEquals(200, run(new FaultInjectionFilter(r), "GET", "/api/v1/x").getStatus());
        assertTrue((System.nanoTime() - t0) / 1_000_000 >= 140);
    }

    @Test
    void interceptor_throwsFaultInjectedException() {
        FaultRegistry r = new FaultRegistry("svc");
        r.replace(60, List.of(spec("x", "exception", 1, Map.of(), Map.of("message", "boom"))));
        FaultContext.enterRequest("/api/v1/x", "GET", null);
        FaultInjectionInterceptor i = new FaultInjectionInterceptor(r);
        FaultInjectedException e = assertThrows(FaultInjectedException.class,
                () -> i.preHandle(new MockHttpServletRequest("GET", "/api/v1/x"), new MockHttpServletResponse(), new Object()));
        assertEquals("boom", e.getMessage());
    }

    // ---------------- DB wrapper ----------------

    /** A fake JDBC connection that fails FAULT_SQL like Postgres would and records executed SQL. */
    private static DataSource fakeDataSource(List<String> executed) {
        Connection conn = (Connection) Proxy.newProxyInstance(Connection.class.getClassLoader(), new Class<?>[]{Connection.class}, (p, m, a) -> {
            if (m.getName().equals("createStatement") || m.getName().equals("prepareStatement")) {
                Class<?> iface = m.getName().equals("prepareStatement") ? PreparedStatement.class : Statement.class;
                String prepared = a != null && a.length > 0 ? String.valueOf(a[0]) : null;
                return Proxy.newProxyInstance(Statement.class.getClassLoader(), new Class<?>[]{iface}, (sp, sm, sa) -> {
                    if (sm.getName().startsWith("execute")) {
                        String sql = sa != null && sa.length > 0 ? String.valueOf(sa[0]) : prepared;
                        if (FaultInjectingDataSource.FAULT_SQL.equals(sql)) throw new SQLSyntaxErrorException("ERROR: relation does not exist", "42P01");
                        executed.add(sql);
                        return sm.getReturnType() == boolean.class ? true : sm.getReturnType() == int.class ? 1 : null;
                    }
                    return null;
                });
            }
            return null;
        });
        return (DataSource) Proxy.newProxyInstance(DataSource.class.getClassLoader(), new Class<?>[]{DataSource.class},
                (p, m, a) -> m.getName().equals("getConnection") ? conn : null);
    }

    @Test
    void dbError_raisesTheDatabasesOwnError_andSkipsTheRealStatement() throws Exception {
        List<String> executed = new ArrayList<>();
        FaultRegistry r = new FaultRegistry("svc");
        FaultInjectingDataSource ds = new FaultInjectingDataSource(fakeDataSource(executed), () -> r);

        try (Connection c = ds.getConnection(); PreparedStatement ps = c.prepareStatement("SELECT * FROM bills")) {
            ps.executeQuery();
        }
        assertEquals(List.of("SELECT * FROM bills"), executed, "no fault -> real statement runs");

        r.replace(60, List.of(spec("d", "db_error", 1, Map.of(), Map.of())));
        try (Connection c = ds.getConnection(); PreparedStatement ps = c.prepareStatement("SELECT * FROM bills")) {
            SQLException e = assertThrows(SQLException.class, ps::executeQuery);
            assertEquals("42P01", e.getSQLState());
        }
        assertEquals(1, executed.size(), "real statement was not executed");
        assertTrue(r.capabilities().contains("db_error"));
    }

    @Test
    void dbUnavailable_failsConnectionAcquisitionAfterTimeout() {
        FaultRegistry r = new FaultRegistry("svc");
        r.replace(60, List.of(spec("u", "db_unavailable", 1, Map.of(), Map.of("timeout_ms", 50))));
        FaultInjectingDataSource ds = new FaultInjectingDataSource(fakeDataSource(new ArrayList<>()), () -> r);
        long t0 = System.nanoTime();
        SQLTransientConnectionException e = assertThrows(SQLTransientConnectionException.class, ds::getConnection);
        assertTrue(e.getMessage().contains("Connection is not available"));
        assertTrue((System.nanoTime() - t0) / 1_000_000 >= 45);
    }

    // ---------------- memory leak ----------------

    @Test
    void memoryLeak_growsToCap_andReleasesWhenStopped() {
        FaultRegistry r = new FaultRegistry("svc");
        MemoryLeakSimulator leak = new MemoryLeakSimulator(r, false);
        r.replace(60, List.of(spec("m", "memory_leak", 1, Map.of(), Map.of("cap_mb", 3, "ramp_seconds", 0))));
        leak.sync();
        assertEquals(3, leak.retainedMb());
        r.replace(60, List.of());
        leak.sync();
        assertEquals(0, leak.retainedMb());
    }

    // ---------------- wire format ----------------

    @Test
    void putBody_deserializes_withOrWithoutSnakeCaseStrategy() throws Exception {
        String json = """
            {"lease_seconds": 45, "faults": [{"id": "x:0:0", "failure_id": "x", "type": "latency", "rate": 0.5,
              "match": {"route": "/api/**"}, "params": {"delay_ms": 2000}}]}""";
        for (ObjectMapper m : List.of(new ObjectMapper(), new ObjectMapper().setPropertyNamingStrategy(PropertyNamingStrategies.SNAKE_CASE))) {
            FaultAgentController.FaultRequest req = m.readValue(json, FaultAgentController.FaultRequest.class);
            assertEquals(45, req.getLeaseSeconds());
            FaultSpec s = req.getFaults().get(0);
            assertEquals("x", s.getFailureId());
            assertEquals(0.5, s.getRate());
            assertEquals(2000, s.longParam("delay_ms", 0));
            assertTrue(m.writeValueAsString(s).contains("\"failure_id\":\"x\""));
        }
    }
}
