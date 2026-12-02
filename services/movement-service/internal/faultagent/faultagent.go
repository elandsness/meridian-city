// GENERATED from libs/fault-agent/go/faultagent/faultagent.go -- edit there, then run scripts/sync-fault-agent.sh
// Package faultagent is the uniform fault agent for Go services -- see libs/fault-agent.
//
//	agent := faultagent.New("iot-simulator", "iot_anomaly")
//	mux.Handle("/admin/faults", agent.AdminHandler())
//	handler := agent.Middleware(mux)            // HTTP faults (latency, http_error, exception)
//	specs := agent.IotAnomalies("gate_sensor")  // service-specific types
//
// API (cluster-internal, not routed by api-gateway):
//
//	PUT    /admin/faults {lease_seconds, faults[]}  replace the whole desired set
//	GET    /admin/faults                            service, capabilities, lease, live faults
//	DELETE /admin/faults                            clear now
//
// A lapsed lease drops everything, so a dead demo-control-api can never leave a fault on.
package faultagent

import (
	"encoding/json"
	"fmt"
	"math"
	"math/rand"
	"net/http"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"
)

// HTTPTypes are supported by every agent.
var HTTPTypes = []string{"latency", "http_error", "exception"}

// Spec is one fault spec as sent by demo-control-api.
type Spec struct {
	ID        string         `json:"id"`
	FailureID string         `json:"failure_id"`
	Type      string         `json:"type"`
	Rate      float64        `json:"rate"`
	Match     map[string]any `json:"match"`
	Params    map[string]any `json:"params"`
}

// MatchString returns a non-empty match field, or "".
func (s Spec) MatchString(key string) string {
	if v, ok := s.Match[key]; ok && v != nil {
		return strings.TrimSpace(fmt.Sprint(v))
	}
	return ""
}

// Num returns a numeric param or def.
func (s Spec) Num(key string, def float64) float64 {
	switch v := s.Params[key].(type) {
	case float64:
		return v
	case int:
		return float64(v)
	case json.Number:
		if f, err := v.Float64(); err == nil {
			return f
		}
	case string:
		var f float64
		if _, err := fmt.Sscan(v, &f); err == nil {
			return f
		}
	}
	return def
}

// Text returns a string param or def.
func (s Spec) Text(key, def string) string {
	if v, ok := s.Params[key]; ok && v != nil && strings.TrimSpace(fmt.Sprint(v)) != "" {
		return fmt.Sprint(v)
	}
	return def
}

// Roll reports whether this spec fires for one independent trial (rate in [0,1]).
func (s Spec) Roll() bool {
	if s.Rate >= 1 {
		return true
	}
	if s.Rate <= 0 {
		return false
	}
	return rand.Float64() < s.Rate
}

// ---------------------------------------------------------------------------
// Globs: "*" = one segment, "**" = any depth (incl. none). Anchored.
// ---------------------------------------------------------------------------

var (
	globMu    sync.Mutex
	globCache = map[string]*regexp.Regexp{}
)

func compileGlob(glob string) *regexp.Regexp {
	var b strings.Builder
	b.WriteString("^")
	for i := 0; i < len(glob); {
		if glob[i] == '*' {
			if i+1 < len(glob) && glob[i+1] == '*' {
				cur := b.String()
				if strings.HasSuffix(cur, "/") {
					b.Reset()
					b.WriteString(cur[:len(cur)-1])
					b.WriteString("(?:/.*)?")
				} else {
					b.WriteString(".*")
				}
				i += 2
			} else {
				b.WriteString("[^/]+")
				i++
			}
			continue
		}
		b.WriteString(regexp.QuoteMeta(string(glob[i])))
		i++
	}
	b.WriteString("/?$")
	return regexp.MustCompile(b.String())
}

// GlobMatches reports whether path matches the route glob (empty glob matches everything).
func GlobMatches(glob, path string) bool {
	if glob == "" {
		return true
	}
	globMu.Lock()
	re, ok := globCache[glob]
	if !ok {
		re = compileGlob(glob)
		globCache[glob] = re
	}
	globMu.Unlock()
	return re.MatchString(path)
}

// IsExcludedPath: the agent's own endpoint and health probes are never faulted.
func IsExcludedPath(path string) bool {
	return path == "" || strings.HasPrefix(path, "/admin") || strings.HasPrefix(path, "/health")
}

// AppliesToRequest checks route/method match and rolls the rate once.
func AppliesToRequest(s Spec, r *http.Request) bool {
	if route := s.MatchString("route"); route != "" && !GlobMatches(route, r.URL.Path) {
		return false
	}
	if method := s.MatchString("method"); method != "" && !strings.EqualFold(method, r.Method) {
		return false
	}
	return s.Roll()
}

// ---------------------------------------------------------------------------
// Agent
// ---------------------------------------------------------------------------

// Agent holds the desired fault set under a lease.
type Agent struct {
	mu        sync.RWMutex
	service   string
	extra     []string
	specs     []Spec
	expiresAt time.Time
	now       func() time.Time

	leakMu      sync.Mutex
	leaked      [][]byte
	leakID      string
	leakStarted time.Time
	tickerOnce  sync.Once
}

// New creates an agent. Service name: FAULT_AGENT_SERVICE_NAME, else OTEL_SERVICE_NAME, else name.
func New(name string, extraCapabilities ...string) *Agent {
	if v := os.Getenv("FAULT_AGENT_SERVICE_NAME"); v != "" {
		name = v
	} else if v := os.Getenv("OTEL_SERVICE_NAME"); v != "" {
		name = v
	}
	return &Agent{service: name, extra: extraCapabilities, now: time.Now}
}

// Capabilities lists the supported fault types.
func (a *Agent) Capabilities() []string {
	caps := append([]string{}, HTTPTypes...)
	caps = append(caps, "memory_leak")
	for _, e := range a.extra {
		dup := false
		for _, c := range caps {
			if c == e {
				dup = true
			}
		}
		if !dup {
			caps = append(caps, e)
		}
	}
	return caps
}

func (a *Agent) supports(t string) bool {
	for _, c := range a.Capabilities() {
		if c == t {
			return true
		}
	}
	return false
}

// Replace swaps the whole desired set under a new lease; unsupported types are rejected.
func (a *Agent) Replace(leaseSeconds int, specs []Spec) (applied []string, rejected []map[string]string) {
	if leaseSeconds <= 0 {
		leaseSeconds = 60
	}
	applied = []string{}
	rejected = []map[string]string{}
	accepted := []Spec{}
	for _, s := range specs {
		if !a.supports(s.Type) {
			rejected = append(rejected, map[string]string{"id": s.ID, "reason": "Unsupported fault type: " + s.Type})
			continue
		}
		s.Rate = math.Max(0, math.Min(1, s.Rate))
		accepted = append(accepted, s)
		applied = append(applied, s.ID)
	}
	a.mu.Lock()
	a.specs = accepted
	a.expiresAt = a.now().Add(time.Duration(leaseSeconds) * time.Second)
	a.mu.Unlock()
	a.syncLeak()
	return applied, rejected
}

// Clear drops everything now.
func (a *Agent) Clear() {
	a.mu.Lock()
	a.specs = nil
	a.expiresAt = time.Time{}
	a.mu.Unlock()
	a.syncLeak()
}

// Active returns the live specs, optionally of one type (empty once the lease lapses).
func (a *Agent) Active(faultType string) []Spec {
	a.mu.RLock()
	defer a.mu.RUnlock()
	if !a.now().Before(a.expiresAt) {
		return nil
	}
	out := []Spec{}
	for _, s := range a.specs {
		if faultType == "" || s.Type == faultType {
			out = append(out, s)
		}
	}
	return out
}

// LeaseExpiresAt returns the lease expiry, or nil when lapsed.
func (a *Agent) LeaseExpiresAt() *time.Time {
	a.mu.RLock()
	defer a.mu.RUnlock()
	if !a.now().Before(a.expiresAt) {
		return nil
	}
	t := a.expiresAt
	return &t
}

// ExpireIfLapsed drops state whose lease has lapsed.
func (a *Agent) ExpireIfLapsed() bool {
	a.mu.Lock()
	lapsed := len(a.specs) > 0 && !a.now().Before(a.expiresAt)
	if lapsed {
		a.specs = nil
	}
	a.mu.Unlock()
	if lapsed {
		a.syncLeak()
	}
	return lapsed
}

// StartTicker runs the 1s housekeeping tick (lease expiry + memory leak) once.
func (a *Agent) StartTicker() {
	a.tickerOnce.Do(func() {
		go func() {
			t := time.NewTicker(time.Second)
			defer t.Stop()
			for range t.C {
				a.ExpireIfLapsed()
				a.syncLeak()
			}
		}()
	})
}

// syncLeak grows retained memory linearly to params.cap_mb over params.ramp_seconds; releases when gone.
func (a *Agent) syncLeak() {
	leaks := a.Active("memory_leak")
	a.leakMu.Lock()
	defer a.leakMu.Unlock()
	if len(leaks) == 0 {
		a.leaked, a.leakID = nil, ""
		return
	}
	s := leaks[0]
	if s.ID != a.leakID {
		a.leaked, a.leakID, a.leakStarted = nil, s.ID, a.now()
	}
	capMB := int(math.Max(1, s.Num("cap_mb", 512)))
	ramp := math.Max(0, s.Num("ramp_seconds", 180))
	progress := 1.0
	if ramp > 0 {
		progress = math.Min(1, a.now().Sub(a.leakStarted).Seconds()/ramp)
	}
	target := int(math.Ceil(float64(capMB) * progress))
	for len(a.leaked) < target {
		chunk := make([]byte, 1<<20)
		for i := 0; i < len(chunk); i += 4096 {
			chunk[i] = 1
		}
		a.leaked = append(a.leaked, chunk)
	}
}

// RetainedMB reports the memory currently held by memory_leak.
func (a *Agent) RetainedMB() int {
	a.leakMu.Lock()
	defer a.leakMu.Unlock()
	return len(a.leaked)
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// AdminHandler serves /admin/faults.
func (a *Agent) AdminHandler() http.Handler {
	a.StartTicker()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			var lease any
			if t := a.LeaseExpiresAt(); t != nil {
				lease = t.UTC().Format(time.RFC3339)
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"service":                 a.service,
				"capabilities":            a.Capabilities(),
				"lease_expires_at":        lease,
				"faults":                  a.Active(""),
				"memory_leak_retained_mb": a.RetainedMB(),
			})
		case http.MethodPut:
			var req struct {
				LeaseSeconds int `json:"lease_seconds"`
				Faults       []struct {
					Spec
					Rate *float64 `json:"rate"` // omitted rate means 1.0
				} `json:"faults"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
				return
			}
			specs := make([]Spec, 0, len(req.Faults))
			for _, f := range req.Faults {
				s := f.Spec
				s.Rate = 1
				if f.Rate != nil {
					s.Rate = *f.Rate
				}
				specs = append(specs, s)
			}
			applied, rejected := a.Replace(req.LeaseSeconds, specs)
			writeJSON(w, http.StatusOK, map[string]any{"applied": applied, "rejected": rejected})
		case http.MethodDelete:
			a.Clear()
			writeJSON(w, http.StatusOK, map[string]string{"status": "cleared"})
		default:
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		}
	})
}

// Middleware applies HTTP faults (latency, http_error, exception -> 500) to every
// non-excluded request, and serves /admin/faults.
func (a *Agent) Middleware(next http.Handler) http.Handler {
	admin := a.AdminHandler()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		if strings.TrimSuffix(path, "/") == "/admin/faults" {
			admin.ServeHTTP(w, r)
			return
		}
		if IsExcludedPath(path) {
			next.ServeHTTP(w, r)
			return
		}
		var delay time.Duration
		var errSpec, excSpec *Spec
		for _, s := range a.Active("") {
			s := s
			switch s.Type {
			case "latency":
				if AppliesToRequest(s, r) {
					ms := s.Num("delay_ms", 1000)
					if j := s.Num("jitter_ms", 0); j > 0 {
						ms += (rand.Float64()*2 - 1) * j
					}
					delay += time.Duration(math.Max(0, ms)) * time.Millisecond
				}
			case "http_error":
				if errSpec == nil && AppliesToRequest(s, r) {
					errSpec = &s
				}
			case "exception":
				if excSpec == nil && AppliesToRequest(s, r) {
					excSpec = &s
				}
			}
		}
		if delay > 0 {
			select {
			case <-time.After(delay):
			case <-r.Context().Done():
				return
			}
		}
		if errSpec != nil {
			status := int(errSpec.Num("status", 503))
			if status < 400 || status > 599 {
				status = 503
			}
			writeJSON(w, status, map[string]any{"error": errSpec.Text("message", "Service unavailable"), "status": status, "fault_injected": true})
			return
		}
		if excSpec != nil {
			// Go has no exceptions: fail the request with a 500 carrying the injected error.
			msg := excSpec.Text("message", fmt.Sprintf("Injected failure while handling %s %s", r.Method, path))
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": msg, "status": 500, "fault_injected": true})
			return
		}
		next.ServeHTTP(w, r)
	})
}

// ---------------------------------------------------------------------------
// iot_anomaly (iot-simulator)
// ---------------------------------------------------------------------------

// IotAnomalies returns the active iot_anomaly specs for a device type.
func (a *Agent) IotAnomalies(deviceType string) []Spec {
	out := []Spec{}
	for _, s := range a.Active("iot_anomaly") {
		if dt := s.Text("device_type", ""); dt == "" || dt == deviceType {
			out = append(out, s)
		}
	}
	return out
}

// AppliesToMetric reports whether an iot_anomaly spec targets this metric
// (params.metric empty = every metric) and rolls its per-device-per-tick rate.
func AppliesToMetric(s Spec, metric string) bool {
	if m := s.Text("metric", ""); m != "" && m != metric {
		return false
	}
	return s.Roll()
}

// ApplyMagnitude shifts a reading per params.magnitude {type: percent|absolute|setValue, value}.
// Deliberately not clamped to the metric's normal range.
func ApplyMagnitude(s Spec, value float64) float64 {
	mag, _ := s.Params["magnitude"].(map[string]any)
	if mag == nil {
		return value
	}
	t, _ := mag["type"].(string)
	v := Spec{Params: mag}.Num("value", 0)
	switch t {
	case "percent":
		return value * (1 + v/100)
	case "absolute":
		return value + v
	case "setValue":
		return v
	}
	return value
}
