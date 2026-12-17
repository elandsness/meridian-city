package config

import "testing"

// The feed's per-industry `config` is the full validator-normalized industry
// block with the iot section nested under its `iot` key -- a different shape
// from the mounted iot-config.json (which IS the iot block). FromIndustryBlock
// bridges the two.

func TestFromIndustryBlockNested(t *testing.T) {
	raw := []byte(`{
		"id": "airport",
		"iot": {
			"enabled": true,
			"tickIntervalMs": 15000,
			"deviceTypes": [{
				"type": "gate_sensor",
				"count": 4,
				"metrics": [{"name": "iot.gate.state", "unit": "1", "min": 0, "max": 1, "pattern": "steady"}]
			}]
		}
	}`)
	cfg, err := FromIndustryBlock(raw)
	if err != nil {
		t.Fatalf("FromIndustryBlock: %v", err)
	}
	if !cfg.Enabled {
		t.Error("enabled: got false want true")
	}
	if got := cfg.EffectiveTickIntervalMs(0); got != 15000 {
		t.Errorf("tick: got %d want 15000", got)
	}
	if len(cfg.DeviceTypes) != 1 {
		t.Fatalf("deviceTypes: got %d want 1", len(cfg.DeviceTypes))
	}
	dt := cfg.DeviceTypes[0]
	if dt.Type != "gate_sensor" || dt.Count != 4 {
		t.Errorf("device type: got %+v", dt)
	}
	if len(dt.Metrics) != 1 || dt.Metrics[0].Name != "iot.gate.state" {
		t.Errorf("metrics: got %+v", dt.Metrics)
	}
}

func TestFromIndustryBlockEmptyAndMissing(t *testing.T) {
	// Empty feed row config => empty config, not an error.
	cfg, err := FromIndustryBlock(nil)
	if err != nil {
		t.Fatalf("nil raw: %v", err)
	}
	if cfg == nil || len(cfg.DeviceTypes) != 0 {
		t.Errorf("nil raw: got %+v want empty config", cfg)
	}

	// An industry block without an `iot` section (not every industry
	// simulates a device fleet) => empty config, not an error.
	cfg, err = FromIndustryBlock([]byte(`{"id": "banking", "transactions": {}}`))
	if err != nil {
		t.Fatalf("block without iot: %v", err)
	}
	if len(cfg.DeviceTypes) != 0 {
		t.Errorf("block without iot: got %+v want empty config", cfg)
	}

	// Explicit null iot section => same treatment.
	cfg, err = FromIndustryBlock([]byte(`{"id": "x", "iot": null}`))
	if err != nil {
		t.Fatalf("null iot: %v", err)
	}
	if len(cfg.DeviceTypes) != 0 {
		t.Errorf("null iot: got %+v want empty config", cfg)
	}
}

func TestFromIndustryBlockMalformed(t *testing.T) {
	// Malformed outer block => error (the caller keeps last-good).
	if _, err := FromIndustryBlock([]byte(`{"id": `)); err == nil {
		t.Error("expected error for malformed outer block")
	}
	// Malformed iot section => error.
	if _, err := FromIndustryBlock([]byte(`{"iot": {"deviceTypes": [`)); err == nil {
		t.Error("expected error for malformed iot section")
	}
}