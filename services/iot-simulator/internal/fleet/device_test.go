package fleet

import (
	"testing"

	"github.com/meridian/iot-simulator/internal/config"
)

func TestDeriveStatus(t *testing.T) {
	metrics := []config.Metric{{Name: "temp", Min: 10, Max: 20}, {Name: "rpm", Min: 0, Max: 100}}
	cases := []struct {
		name   string
		values map[string]float64
		want   string
	}{
		{"in range", map[string]float64{"temp": 15, "rpm": 50}, StatusOK},
		{"slightly out", map[string]float64{"temp": 21, "rpm": 50}, StatusWarning},
		{"far out", map[string]float64{"temp": 15, "rpm": 140}, StatusAlert},
		{"below", map[string]float64{"temp": 9, "rpm": -30}, StatusAlert},
		{"missing value", map[string]float64{}, StatusOK},
	}
	for _, c := range cases {
		if got := deriveStatus(metrics, c.values); got != c.want {
			t.Errorf("%s: got %q want %q", c.name, got, c.want)
		}
	}
}

func TestSnapshotCarriesZoneAndStatus(t *testing.T) {
	d := &Device{ID: "pump-001", Type: "pump", Zone: "north",
		metrics: []config.Metric{{Name: "psi", Min: 0, Max: 10}},
		values:  map[string]float64{"psi": 5}}
	s := d.Snapshot()
	if s.Zone != "north" || s.Status != StatusOK {
		t.Fatalf("got zone=%q status=%q", s.Zone, s.Status)
	}
}
