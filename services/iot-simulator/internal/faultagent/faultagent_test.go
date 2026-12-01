// GENERATED from libs/fault-agent/go/faultagent/faultagent_test.go -- edit there, then run scripts/sync-fault-agent.sh
package faultagent

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// Canonical fault-agent tests -- synced into every Go service next to the agent.

func spec(id, typ string, rate float64, match, params map[string]any) Spec {
	return Spec{ID: id, FailureID: "f", Type: typ, Rate: rate, Match: match, Params: params}
}

func TestGlobs(t *testing.T) {
	cases := []struct {
		glob, path string
		want       bool
	}{
		{"/api/v1/bills/**", "/api/v1/bills", true},
		{"/api/v1/bills/**", "/api/v1/bills/1/pay", true},
		{"/api/v1/bills/**", "/api/v1/billsx", false},
		{"/api/v1/*", "/api/v1/x", true},
		{"/api/v1/*", "/api/v1/x/y", false},
		{"/api/v1/*", "/zz/api/v1/x", false},
		{"/api.v1", "/apixv1", false},
		{"", "/anything", true},
	}
	for _, c := range cases {
		if got := GlobMatches(c.glob, c.path); got != c.want {
			t.Errorf("GlobMatches(%q, %q) = %v, want %v", c.glob, c.path, got, c.want)
		}
	}
}

func TestReplaceRejectsUnsupportedAndLeaseExpires(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	a := New("svc", "iot_anomaly")
	a.now = func() time.Time { return now }
	applied, rejected := a.Replace(60, []Spec{spec("ok", "latency", 1, nil, nil), spec("nope", "db_error", 1, nil, nil)})
	if len(applied) != 1 || applied[0] != "ok" || len(rejected) != 1 || rejected[0]["id"] != "nope" {
		t.Fatalf("applied=%v rejected=%v", applied, rejected)
	}
	a.Replace(60, nil)
	if len(a.Active("")) != 0 {
		t.Fatal("full replacement expected")
	}
	a.Replace(60, []Spec{spec("ok", "latency", 1, nil, nil)})
	now = now.Add(61 * time.Second)
	if len(a.Active("")) != 0 || a.LeaseExpiresAt() != nil {
		t.Fatal("lease should have lapsed")
	}
	if !a.ExpireIfLapsed() {
		t.Fatal("expected ExpireIfLapsed to report expiry")
	}
}

func do(h http.Handler, method, path, body string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(method, path, strings.NewReader(body)))
	return rec
}

func TestMiddlewareAdminAndHTTPFaults(t *testing.T) {
	a := New("svc")
	ok := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) })
	h := a.Middleware(ok)

	rec := do(h, "PUT", "/admin/faults", `{"lease_seconds":30,"faults":[{"id":"e","type":"http_error","match":{"route":"/api/**"},"params":{"status":502}}]}`)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"applied":["e"]`) {
		t.Fatalf("PUT: %d %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(do(h, "GET", "/admin/faults", "").Body.String(), `"service":"svc"`) {
		t.Fatal("GET /admin/faults")
	}
	if rec := do(h, "GET", "/api/v1/x?q=1", ""); rec.Code != 502 || !strings.Contains(rec.Body.String(), `"fault_injected":true`) {
		t.Fatalf("http_error: %d", rec.Code)
	}
	if rec := do(h, "GET", "/other", ""); rec.Code != 200 {
		t.Fatalf("unmatched route: %d", rec.Code)
	}
	if rec := do(h, "GET", "/health", ""); rec.Code != 200 {
		t.Fatalf("health excluded: %d", rec.Code)
	}

	a.Replace(60, []Spec{spec("x", "exception", 1, nil, nil)})
	if rec := do(h, "GET", "/api/v1/x", ""); rec.Code != 500 {
		t.Fatalf("exception: %d", rec.Code)
	}

	a.Replace(60, []Spec{spec("l", "latency", 1, nil, map[string]any{"delay_ms": 120.0})})
	start := time.Now()
	do(h, "GET", "/api/v1/x", "")
	if time.Since(start) < 110*time.Millisecond {
		t.Fatal("latency not applied")
	}

	if rec := do(h, "DELETE", "/admin/faults", ""); rec.Code != 200 || len(a.Active("")) != 0 {
		t.Fatal("DELETE should clear")
	}
}

func TestOmittedRateMeansAlways(t *testing.T) {
	a := New("svc")
	do(a.AdminHandler(), "PUT", "/admin/faults", `{"lease_seconds":30,"faults":[{"id":"l","type":"latency"}]}`)
	if got := a.Active(""); len(got) != 1 || got[0].Rate != 1 {
		t.Fatalf("got %+v", got)
	}
}

func TestIotAnomaly(t *testing.T) {
	a := New("iot-simulator", "iot_anomaly")
	a.Replace(60, []Spec{spec("i", "iot_anomaly", 1, nil, map[string]any{
		"device_type": "gate_sensor", "metric": "iot.gate.temp",
		"magnitude": map[string]any{"type": "percent", "value": -40.0},
	})})
	if len(a.IotAnomalies("gate_sensor")) != 1 || len(a.IotAnomalies("camera")) != 0 {
		t.Fatal("device type filter")
	}
	s := a.IotAnomalies("gate_sensor")[0]
	if !AppliesToMetric(s, "iot.gate.temp") || AppliesToMetric(s, "iot.gate.other") {
		t.Fatal("metric filter")
	}
	if got := ApplyMagnitude(s, 100); got != 60 {
		t.Fatalf("percent: %v", got)
	}
	abs := spec("a", "iot_anomaly", 1, nil, map[string]any{"magnitude": map[string]any{"type": "absolute", "value": 5.0}})
	set := spec("s", "iot_anomaly", 1, nil, map[string]any{"magnitude": map[string]any{"type": "setValue", "value": 7.0}})
	if ApplyMagnitude(abs, 10) != 15 || ApplyMagnitude(set, 10) != 7 {
		t.Fatal("absolute/setValue")
	}
}

func TestMemoryLeakGrowsAndReleases(t *testing.T) {
	a := New("svc")
	a.Replace(60, []Spec{spec("m", "memory_leak", 1, nil, map[string]any{"cap_mb": 3.0, "ramp_seconds": 0.0})})
	if a.RetainedMB() != 3 {
		t.Fatalf("retained %d", a.RetainedMB())
	}
	a.Replace(60, nil)
	if a.RetainedMB() != 0 {
		t.Fatal("not released")
	}
}
