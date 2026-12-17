package faultgate

import "testing"

// Gates are keyed (industry, device type): the same device type name in two
// industries carries independent fault state (Phase 3 FR-4.3).

func TestRegistryPerIndustryIsolation(t *testing.T) {
	r := NewRegistry()
	g := Gate{Enabled: true, Rate: 0.5, Magnitude: Magnitude{Type: "percent", Value: 100}}
	r.Set("city", "train", g)

	// Same device type, different industry: independent state.
	if _, ok := r.Get("airport", "train"); ok {
		t.Error("airport/train gate should not exist after setting city/train")
	}
	got, ok := r.Get("city", "train")
	if !ok {
		t.Fatal("city/train gate missing")
	}
	if !got.Enabled || got.Rate != 0.5 {
		t.Errorf("city/train gate: got %+v", got)
	}

	// Clear removes only the keyed pair.
	r.Clear("city", "train")
	if _, ok := r.Get("city", "train"); ok {
		t.Error("city/train gate survived Clear")
	}
}

func TestRegistryListScopedToIndustry(t *testing.T) {
	r := NewRegistry()
	r.Set("city", "train", Gate{Enabled: true, Rate: 0.1})
	r.Set("city", "door", Gate{Enabled: true, Rate: 0.2})
	r.Set("airport", "train", Gate{Enabled: true, Rate: 0.9})

	city := r.List("city")
	if len(city) != 2 {
		t.Fatalf("city gates: got %d want 2", len(city))
	}
	if _, ok := city["train"]; !ok {
		t.Error("city list missing train")
	}
	if _, ok := city["door"]; !ok {
		t.Error("city list missing door")
	}

	airport := r.List("airport")
	if len(airport) != 1 {
		t.Fatalf("airport gates: got %d want 1", len(airport))
	}
	if _, ok := airport["train"]; !ok {
		t.Error("airport list missing train")
	}

	// Unknown industry => empty map (never nil-panic for callers ranging).
	if got := r.List("nowhere"); len(got) != 0 {
		t.Errorf("unknown industry: got %d want 0", len(got))
	}
}

func TestGateApplies(t *testing.T) {
	// Disabled gate never fires.
	disabled := Gate{Enabled: false, Rate: 1.0}
	if disabled.Applies("iot.train.speed", 0.0) {
		t.Error("disabled gate fired")
	}

	// Metric-scoped gate fires only for its metric; roll < rate fires.
	scoped := Gate{Enabled: true, Rate: 0.5, Metric: "iot.train.speed"}
	if !scoped.Applies("iot.train.speed", 0.4) {
		t.Error("scoped gate should fire for its metric at roll < rate")
	}
	if scoped.Applies("iot.train.speed", 0.5) {
		t.Error("scoped gate should not fire at roll >= rate")
	}
	if scoped.Applies("iot.door.state", 0.0) {
		t.Error("scoped gate fired for a non-target metric")
	}

	// Empty metric = every metric on this device type.
	all := Gate{Enabled: true, Rate: 1.0}
	if !all.Applies("anything", 0.999) {
		t.Error("unscoped gate should fire for any metric at roll < rate")
	}
}

func TestGateApplyMagnitude(t *testing.T) {
	cases := []struct {
		name string
		gate Gate
		in   float64
		want float64
	}{
		{"percent", Gate{Magnitude: Magnitude{Type: "percent", Value: 100}}, 50, 100},
		{"absolute", Gate{Magnitude: Magnitude{Type: "absolute", Value: 25}}, 50, 75},
		{"setValue", Gate{Magnitude: Magnitude{Type: "setValue", Value: 7}}, 50, 7},
		{"unknown magnitude is a no-op", Gate{Magnitude: Magnitude{Type: "weird"}}, 50, 50},
		{"empty magnitude is a no-op", Gate{}, 50, 50},
	}
	for _, tc := range cases {
		if got := tc.gate.Apply(tc.in); got != tc.want {
			t.Errorf("%s: Apply(%v) = %v want %v", tc.name, tc.in, got, tc.want)
		}
	}
}