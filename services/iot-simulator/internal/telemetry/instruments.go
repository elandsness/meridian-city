package telemetry

import (
	"fmt"
	"sync"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/metric"
)

// Instruments holds one synchronous Float64Gauge per configured metric name.
// NewInstruments pre-creates the boot config's set; Gauge() then lazily
// creates gauges for metric names that only exist in feed-loaded industry
// configs (Phase 3: each industry declares its own iot metrics), so a newly
// uploaded industry's metrics export without a restart.
type Instruments struct {
	meter    metric.Meter
	mu       sync.Mutex
	gaugeMap map[string]metric.Float64Gauge
}

// NewInstruments creates a gauge for every (name, unit) pair.
func NewInstruments(metricUnits map[string]string) (*Instruments, error) {
	in := &Instruments{
		meter:    otel.Meter("iot-simulator"),
		gaugeMap: make(map[string]metric.Float64Gauge, len(metricUnits)),
	}
	for name, unit := range metricUnits {
		g, err := in.meter.Float64Gauge(name, metric.WithUnit(unit))
		if err != nil {
			return nil, fmt.Errorf("create gauge %q: %w", name, err)
		}
		in.gaugeMap[name] = g
	}
	return in, nil
}

// Gauge returns the gauge for name, creating it on first use. ok is false only
// when instrument creation fails.
func (in *Instruments) Gauge(name, unit string) (metric.Float64Gauge, bool) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if g, ok := in.gaugeMap[name]; ok {
		return g, true
	}
	g, err := in.meter.Float64Gauge(name, metric.WithUnit(unit))
	if err != nil {
		return nil, false
	}
	in.gaugeMap[name] = g
	return g, true
}
