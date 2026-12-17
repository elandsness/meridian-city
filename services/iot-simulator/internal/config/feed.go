package config

import "encoding/json"

// FromIndustryBlock derives the iot fleet config from a demo-config feed row.
// The feed's per-industry `config` is the full validator-normalized industry
// block, with the iot section nested under its `iot` key -- a different shape
// from the mounted iot-config.json (which IS the iot block; see Load). An
// industry block without an `iot` section yields an empty config (no devices),
// not an error: not every industry simulates a device fleet.
func FromIndustryBlock(raw []byte) (*Config, error) {
	if len(raw) == 0 {
		return &Config{}, nil
	}
	var block struct {
		Iot json.RawMessage `json:"iot"`
	}
	if err := json.Unmarshal(raw, &block); err != nil {
		return nil, err
	}
	if len(block.Iot) == 0 {
		return &Config{}, nil
	}
	var cfg Config
	if err := json.Unmarshal(block.Iot, &cfg); err != nil {
		return nil, err
	}
	return &cfg, nil
}
