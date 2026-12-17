package fleet

import (
	"sync"
	"time"

	"github.com/meridian/iot-simulator/internal/config"
)

// Device is one simulated device instance (a specific train, door, switch,
// ...). Its metric/log config is copied in at spawn time so the tick loop
// never needs to re-resolve the owning type.
type Device struct {
	ID        string
	Industry  string // owning industry ("" in the degenerate no-industry state)
	Type      string
	ParentID  string
	Zone      string
	CreatedAt time.Time

	seq int // 1-based instance number within its type; drives zone round-robin

	metrics        []config.Metric
	logCfg         *config.LogConfig
	tickIntervalMs int

	mu     sync.RWMutex
	values map[string]float64
	cancel func()
}

// Snapshot is the JSON-serializable view of a device returned by the admin API.
type Snapshot struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	ParentID string `json:"parent_id,omitempty"`
	Zone     string `json:"zone,omitempty"`
	// Status is derived from the current readings against each metric's
	// configured normal [min,max]: "ok" when all are in range, "warning" when
	// any is out of range, "alert" when any is out by more than a quarter of
	// that metric's span (what fault gates / iot_anomaly faults produce).
	Status string             `json:"status"`
	Values map[string]float64 `json:"values"`
}

func (d *Device) Snapshot() Snapshot {
	d.mu.RLock()
	defer d.mu.RUnlock()
	values := make(map[string]float64, len(d.values))
	for k, v := range d.values {
		values[k] = v
	}
	return Snapshot{
		ID:       d.ID,
		Type:     d.Type,
		ParentID: d.ParentID,
		Zone:     d.Zone,
		Status:   deriveStatus(d.metrics, values),
		Values:   values,
	}
}

const (
	StatusOK      = "ok"
	StatusWarning = "warning"
	StatusAlert   = "alert"
)

// alertSpanFraction: how far outside [min,max], as a fraction of the span,
// a reading must be before the device reads as "alert" rather than "warning".
const alertSpanFraction = 0.25

func deriveStatus(metrics []config.Metric, values map[string]float64) string {
	status := StatusOK
	for _, m := range metrics {
		v, ok := values[m.Name]
		if !ok {
			continue
		}
		var over float64
		switch {
		case v > m.Max:
			over = v - m.Max
		case v < m.Min:
			over = m.Min - v
		default:
			continue
		}
		span := m.Max - m.Min
		if span <= 0 || over > span*alertSpanFraction {
			return StatusAlert
		}
		status = StatusWarning
	}
	return status
}

func (d *Device) getValue(metric string) float64 {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.values[metric]
}

func (d *Device) setValue(metric string, v float64) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.values[metric] = v
}
