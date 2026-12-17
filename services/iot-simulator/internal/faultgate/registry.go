// Package faultgate implements ongoing, probabilistic problem injection
// scoped to (industry, device type) -- the same {enabled, rate} admin shape
// as entity-engine's FaultGateRegistry, extended with an optional metric
// target and a magnitude (percent / absolute / set-value) describing how
// the metric should be pushed when the gate fires.
//
// Phase 3 (FR-4.3): gates are keyed per industry, so the same device type
// name in two industries carries independent fault state. Requests without
// an industry header resolve to the service's default industry (see
// fleet.Manager.DefaultIndustry), which keeps the legacy scenario-shim path
// working unchanged.
package faultgate

import (
	"strings"
	"sync"
)

// Magnitude describes how a faulted metric's value should be altered.
type Magnitude struct {
	Type  string  `json:"type"` // percent | absolute | setValue
	Value float64 `json:"value"`
}

// Gate is the admin-configurable fault state for one device type.
type Gate struct {
	Enabled   bool      `json:"enabled"`
	Rate      float64   `json:"rate"`             // probability per device per tick, 0..1
	Metric    string    `json:"metric,omitempty"` // empty = every metric on this device type
	Magnitude Magnitude `json:"magnitude"`
}

// Registry holds the current fault gate per (industry, device type). Zero
// value is ready to use.
type Registry struct {
	mu    sync.RWMutex
	gates map[string]Gate // key: industry + "\x00" + deviceType
}

func NewRegistry() *Registry {
	return &Registry{gates: make(map[string]Gate)}
}

func gateKey(industry, deviceType string) string {
	return industry + "\x00" + deviceType
}

func (r *Registry) Get(industry, deviceType string) (Gate, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	g, ok := r.gates[gateKey(industry, deviceType)]
	return g, ok
}

func (r *Registry) Set(industry, deviceType string, g Gate) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.gates[gateKey(industry, deviceType)] = g
}

func (r *Registry) Clear(industry, deviceType string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.gates, gateKey(industry, deviceType))
}

// PurgeIndustry removes every gate for one industry. Called when the feed
// retires an industry so a re-upload of the same id starts clean (F3.2):
// fault gates are runtime admin state that must not outlive their industry.
func (r *Registry) PurgeIndustry(industry string) {
	prefix := industry + "\x00"
	r.mu.Lock()
	defer r.mu.Unlock()
	for k := range r.gates {
		if strings.HasPrefix(k, prefix) {
			delete(r.gates, k)
		}
	}
}

// List returns the gates active for one industry, keyed by device type --
// the shape the admin API (and demo-control's scenario-shim reset) consumes.
func (r *Registry) List(industry string) map[string]Gate {
	prefix := industry + "\x00"
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make(map[string]Gate)
	for k, v := range r.gates {
		if strings.HasPrefix(k, prefix) {
			out[strings.TrimPrefix(k, prefix)] = v
		}
	}
	return out
}

// Applies reports whether this gate should fire this tick for one device,
// and whether it targets the given metric.
func (g Gate) Applies(metricName string, roll float64) bool {
	if !g.Enabled {
		return false
	}
	if g.Metric != "" && g.Metric != metricName {
		return false
	}
	return roll < g.Rate
}

// Apply shifts value per the gate's magnitude. Deliberately NOT clamped to
// the metric's normal [min,max] -- the point of a fault is to push the
// reading outside its normal range so Dynatrace's own anomaly detection has
// something real to react to.
func (g Gate) Apply(value float64) float64 {
	switch g.Magnitude.Type {
	case "percent":
		return value * (1 + g.Magnitude.Value/100)
	case "absolute":
		return value + g.Magnitude.Value
	case "setValue":
		return g.Magnitude.Value
	default:
		return value
	}
}
