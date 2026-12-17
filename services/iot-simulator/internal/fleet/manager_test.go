package fleet

import (
	"context"
	"testing"

	"github.com/meridian/iot-simulator/internal/config"
	"github.com/meridian/iot-simulator/internal/faultgate"
	"github.com/meridian/iot-simulator/internal/industryctx"
	"github.com/meridian/iot-simulator/internal/industryfeed"
	"github.com/meridian/iot-simulator/internal/telemetry"
)

// testConfig builds a minimal iot config: one top type with N count, one
// metric, optional children. Tick is set high so test goroutines stay quiet.
func testConfig(count int, childType string, childCount int) *config.Config {
	dt := config.DeviceType{
		Type:     "train",
		Count:    count,
		Metrics:  []config.Metric{{Name: "iot.train.speed", Unit: "km/h", Min: 0, Max: 100, Pattern: "steady"}},
	}
	if childType != "" {
		dt.Children = []config.ChildDeviceType{{
			Type:           childType,
			CountPerParent: childCount,
			Metrics:        []config.Metric{{Name: "iot.door.state", Unit: "1", Min: 0, Max: 1, Pattern: "steady"}},
		}}
	}
	return &config.Config{Enabled: true, TickIntervalMs: 3600000, DeviceTypes: []config.DeviceType{dt}}
}

func testManager(t *testing.T) *Manager {
	t.Helper()
	instruments, err := telemetry.NewInstruments(map[string]string{"iot.train.speed": "km/h"})
	if err != nil {
		t.Fatalf("instruments: %v", err)
	}
	logs := telemetry.NewLogEmitter()
	return NewManager(faultgate.NewRegistry(), nil, instruments, logs)
}

func TestSeedAndInitializePerIndustry(t *testing.T) {
	m := testManager(t)
	m.SetBootIndustry("city")
	m.SeedIndustry("city", testConfig(2, "", 0))
	m.SeedIndustry("airport", testConfig(1, "gate_sensor", 2))
	m.Initialize(context.Background())

	city := m.ListDevices("city", "")
	if len(city) != 2 {
		t.Fatalf("city devices: got %d want 2", len(city))
	}
	for _, s := range city {
		if s.ID[:5] != "city:" {
			t.Errorf("city device ID %q not namespaced", s.ID)
		}
	}

	// airport has 1 top train + 2 gate_sensor children = 3 devices
	airport := m.ListDevices("airport", "")
	if len(airport) != 3 {
		t.Fatalf("airport devices: got %d want 3", len(airport))
	}
	// Industries are isolated: an unknown industry has no fleet.
	if got := m.ListDevices("nowhere", ""); len(got) != 0 {
		t.Errorf("unknown industry devices: got %d want 0", len(got))
	}
}

func TestDefaultIndustryResolution(t *testing.T) {
	m := testManager(t)
	if got := m.DefaultIndustry(); got != "" {
		t.Errorf("degenerate default: got %q want \"\"", got)
	}
	m.SetBootIndustry("city")
	if got := m.DefaultIndustry(); got != "city" {
		t.Errorf("boot default: got %q want city", got)
	}
	// ResolveIndustry prefers the request context (X-Meridian-Industry header).
	ctx := industryctx.WithIndustry(context.Background(), "airport")
	if got := m.ResolveIndustry(ctx); got != "airport" {
		t.Errorf("header industry: got %q want airport", got)
	}
	if got := m.ResolveIndustry(context.Background()); got != "city" {
		t.Errorf("fallback industry: got %q want city", got)
	}
}

func TestDeviceIDNamespacing(t *testing.T) {
	if got := deviceID("", "train", 1); got != "train-001" {
		t.Errorf("degenerate ID: got %q want train-001", got)
	}
	if got := deviceID("city", "train", 1); got != "city:train-001" {
		t.Errorf("namespaced ID: got %q want city:train-001", got)
	}
}

func TestAddDevicesResolvesIndustry(t *testing.T) {
	m := testManager(t)
	m.SetBootIndustry("city")
	m.SeedIndustry("city", testConfig(1, "door", 1))
	m.Initialize(context.Background())

	ctx := industryctx.WithIndustry(context.Background(), "city")
	items, err := m.AddDevices(ctx, "train", 1, "")
	if err != nil {
		t.Fatalf("AddDevices: %v", err)
	}
	// 1 new top + its 1 child
	if len(items) != 2 {
		t.Fatalf("added items: got %d want 2", len(items))
	}
	if got := m.ListDevices("city", "train"); len(got) != 2 {
		t.Errorf("city trains after add: got %d want 2", len(got))
	}

	// Unknown device type still errors.
	if _, err := m.AddDevices(ctx, "spaceship", 1, ""); err == nil {
		t.Error("expected error for unconfigured device type")
	}
}

func TestRemoveDeviceExactLookup(t *testing.T) {
	m := testManager(t)
	m.SetBootIndustry("city")
	m.SeedIndustry("city", testConfig(1, "", 0))
	m.Initialize(context.Background())

	devices := m.ListDevices("city", "")
	if len(devices) != 1 {
		t.Fatalf("devices: got %d want 1", len(devices))
	}
	if err := m.RemoveDevice(devices[0].ID); err != nil {
		t.Fatalf("RemoveDevice: %v", err)
	}
	if got := m.ListDevices("city", ""); len(got) != 0 {
		t.Errorf("after remove: got %d want 0", len(got))
	}
	if err := m.RemoveDevice("city:train-999"); err == nil {
		t.Error("expected error removing unknown device")
	}
}

// feedSnapshot builds a feed page JSON in the demo-control wire contract.
func feedSnapshot(t *testing.T, version int64, defaultID string, rows ...string) *industryfeed.Feed {
	t.Helper()
	page := `{"config_version":` + itoa(version) + `,"default_industry_id":"` + defaultID + `","industries":[` + join(rows, ",") + `]}`
	snap, err := industryfeed.ParsePage([]byte(page))
	if err != nil {
		t.Fatalf("parse feed page: %v", err)
	}
	return industryfeed.New(industryfeed.FetcherFunc(func(int64) (*industryfeed.Snapshot, error) {
		return snap, nil
	}), 0)
}

func itoa(v int64) string {
	if v == 0 {
		return "0"
	}
	var b []byte
	for v > 0 {
		b = append([]byte{byte('0' + v%10)}, b...)
		v /= 10
	}
	return string(b)
}

func join(parts []string, sep string) string {
	out := ""
	for i, p := range parts {
		if i > 0 {
			out += sep
		}
		out += p
	}
	return out
}

func row(id, status, iotJSON string) string {
	return `{"industry_id":"` + id + `","status":"` + status + `","is_default":false,"config":` + iotJSON + `}`
}

func TestSyncFromFeedLifecycle(t *testing.T) {
	m := testManager(t)
	m.SetBootIndustry("city")
	m.SeedIndustry("city", testConfig(1, "", 0))
	m.Initialize(context.Background())

	// First sync: feed adds airport; city row unchanged shape keeps its population.
	feed := feedSnapshot(t, 1, "city",
		row("city", "active", `{"iot":{"enabled":true,"deviceTypes":[{"type":"train","count":1,"metrics":[{"name":"iot.train.speed","unit":"km/h","min":0,"max":100,"pattern":"steady"}]}]}}`),
		row("airport", "active", `{"iot":{"enabled":true,"deviceTypes":[{"type":"gate_sensor","count":2,"metrics":[{"name":"iot.gate.state","unit":"1","min":0,"max":1,"pattern":"steady"}]}]}}`),
	)
	feed.PollOnce()
	if !m.SyncFromFeed(feed) {
		t.Fatal("first sync should report a change")
	}
	if got := len(m.ListDevices("airport", "")); got != 2 {
		t.Errorf("airport devices after sync: got %d want 2", got)
	}
	if got := len(m.ListDevices("city", "")); got != 1 {
		t.Errorf("city devices after sync: got %d want 1", got)
	}

	// Same version: no change reported, populations untouched.
	if m.SyncFromFeed(feed) {
		t.Error("second sync at same version should be a no-op")
	}

	// Second sync: airport config changed (count 2 -> 3) => respawn; city row
	// enters removal state => population stops and fleet is dropped.
	feed2 := feedSnapshot(t, 2, "city",
		row("city", "removing", `{"iot":{"enabled":true,"deviceTypes":[{"type":"train","count":1,"metrics":[{"name":"iot.train.speed","unit":"km/h","min":0,"max":100,"pattern":"steady"}]}]}}`),
		row("airport", "active", `{"iot":{"enabled":true,"deviceTypes":[{"type":"gate_sensor","count":3,"metrics":[{"name":"iot.gate.state","unit":"1","min":0,"max":1,"pattern":"steady"}]}]}}`),
	)
	feed2.PollOnce()
	if !m.SyncFromFeed(feed2) {
		t.Fatal("version bump should report a change")
	}
	if got := len(m.ListDevices("airport", "")); got != 3 {
		t.Errorf("airport devices after respawn: got %d want 3", got)
	}
	if got := len(m.ListDevices("city", "")); got != 0 {
		t.Errorf("removed city devices: got %d want 0", got)
	}

	// A malformed iot block for a NEW industry must not disturb the others
	// (per-industry last-known-good). The page JSON stays valid -- only this
	// row's config fails to derive a fleet.
	feed3 := feedSnapshot(t, 3, "city",
		row("airport", "active", `{"iot":{"enabled":true,"deviceTypes":[{"type":"gate_sensor","count":3,"metrics":[{"name":"iot.gate.state","unit":"1","min":0,"max":1,"pattern":"steady"}]}]}}`),
		row("broken", "active", `{"iot": 42}`), // intentionally not a valid iot block
	)
	feed3.PollOnce()
	m.SyncFromFeed(feed3) // should not panic; airport keeps 3 devices
	if got := len(m.ListDevices("airport", "")); got != 3 {
		t.Errorf("airport devices after broken row: got %d want 3", got)
	}
	m.StopAll()
}

func TestSyncFromFeedEmptyKeepsSeed(t *testing.T) {
	m := testManager(t)
	m.SetBootIndustry("city")
	m.SeedIndustry("city", testConfig(1, "", 0))
	m.Initialize(context.Background())

	// demo-control has no configs yet (version 0, no rows): keep the seed.
	feed := feedSnapshot(t, 0, "")
	feed.PollOnce()
	m.SyncFromFeed(feed)
	if got := len(m.ListDevices("city", "")); got != 1 {
		t.Errorf("seeded devices after empty feed: got %d want 1", got)
	}
	m.StopAll()
}

// FR-6.6/AC-6: the boot (install-time) industry is feed-managed from the first
// poll -- when the feed stops serving it (row removed, id gone entirely), the
// seeded fleet stops within one poll instead of regenerating forever.
func TestSyncFromFeedStopsBootIndustryWhenFeedOmitsIt(t *testing.T) {
	m := testManager(t)
	m.SetBootIndustry("city")
	m.SeedIndustry("city", testConfig(2, "", 0))
	m.Initialize(context.Background())
	if got := len(m.ListDevices("city", "")); got != 2 {
		t.Fatalf("boot devices: got %d want 2", got)
	}

	// Feed serves a different industry set (city removed upstream).
	feed := feedSnapshot(t, 1, "airport",
		row("airport", "active", `{"iot":{"enabled":true,"deviceTypes":[{"type":"gate_sensor","count":1,"metrics":[{"name":"iot.gate.state","unit":"1","min":0,"max":1,"pattern":"steady"}]}]}}`),
	)
	feed.PollOnce()
	if !m.SyncFromFeed(feed) {
		t.Fatal("sync should report a change")
	}
	if got := len(m.ListDevices("city", "")); got != 0 {
		t.Errorf("removed boot industry devices: got %d want 0", got)
	}
	if got := len(m.ListDevices("airport", "")); got != 1 {
		t.Errorf("feed industry devices: got %d want 1", got)
	}

	// Re-upload of the id: the feed serving it again respawns the population.
	feed2 := feedSnapshot(t, 2, "city",
		row("city", "active", `{"iot":{"enabled":true,"deviceTypes":[{"type":"train","count":1,"metrics":[{"name":"iot.train.speed","unit":"km/h","min":0,"max":100,"pattern":"steady"}]}]}}`),
		row("airport", "active", `{"iot":{"enabled":true,"deviceTypes":[{"type":"gate_sensor","count":1,"metrics":[{"name":"iot.gate.state","unit":"1","min":0,"max":1,"pattern":"steady"}]}]}}`),
	)
	feed2.PollOnce()
	m.SyncFromFeed(feed2)
	if got := len(m.ListDevices("city", "")); got != 1 {
		t.Errorf("re-uploaded boot industry devices: got %d want 1", got)
	}
	m.StopAll()
}

// F3.1: an industry header the manager does not serve is rejected at the door
// instead of materializing a phantom fleet the feed will never retire.
func TestAddDevicesRejectsUnknownIndustry(t *testing.T) {
	m := testManager(t)
	m.SetBootIndustry("city")
	m.SeedIndustry("city", testConfig(1, "", 0))
	m.Initialize(context.Background())

	unknown := industryctx.WithIndustry(context.Background(), "nowhere")
	if _, err := m.AddDevices(unknown, "train", 1, ""); err == nil {
		t.Error("expected AddDevices for an unknown industry to be rejected")
	}
	if got := m.ListDevices("nowhere", ""); len(got) != 0 {
		t.Errorf("phantom fleet devices: got %d want 0", len(got))
	}
	// A served (boot) industry still works.
	city := industryctx.WithIndustry(context.Background(), "city")
	if _, err := m.AddDevices(city, "train", 1, ""); err != nil {
		t.Errorf("AddDevices for boot industry: %v", err)
	}
	m.StopAll()
}

// F3.2: fault gates are runtime admin state that must not outlive their
// industry -- removing it purges its gates so a re-upload starts clean.
func TestSyncFromFeedPurgesGatesOnRemoval(t *testing.T) {
	m := testManager(t)
	m.SetBootIndustry("city")
	m.SeedIndustry("city", testConfig(1, "", 0))
	m.Initialize(context.Background())

	m.gates.Set("city", "train", faultgate.Gate{Enabled: true, Rate: 1.0})
	if _, ok := m.gates.Get("city", "train"); !ok {
		t.Fatal("gate should be set before removal")
	}

	// The feed stops serving city => its gates are purged.
	feed := feedSnapshot(t, 1, "airport",
		row("airport", "active", `{"iot":{"enabled":true,"deviceTypes":[{"type":"gate_sensor","count":1,"metrics":[{"name":"iot.gate.state","unit":"1","min":0,"max":1,"pattern":"steady"}]}]}}`),
	)
	feed.PollOnce()
	m.SyncFromFeed(feed)
	if _, ok := m.gates.Get("city", "train"); ok {
		t.Error("city gates should be purged after the industry is removed")
	}
	m.StopAll()
}

// F3.3: devices recycle only when the iot section -- the sole part devices
// consume -- changes. A replace that alters only a non-iot field must not.
func TestSyncFromFeedNoRespawnWhenOnlyNonIotChanges(t *testing.T) {
	m := testManager(t)
	const iot = `{"enabled":true,"deviceTypes":[{"type":"train","count":1,"metrics":[{"name":"iot.train.speed","unit":"km/h","min":0,"max":100,"pattern":"steady"}]}]}`

	feed1 := feedSnapshot(t, 1, "airport", row("airport", "active", `{"iot":`+iot+`,"marker":1}`))
	feed1.PollOnce()
	if !m.SyncFromFeed(feed1) {
		t.Fatal("first sync should spawn airport")
	}
	// Same iot section, only the non-iot marker differs => no recycle.
	feed2 := feedSnapshot(t, 2, "airport", row("airport", "active", `{"iot":`+iot+`,"marker":2}`))
	feed2.PollOnce()
	if m.SyncFromFeed(feed2) {
		t.Error("a non-iot-only replace must not recycle devices (F3.3)")
	}
	// The iot section itself changes (count 1 -> 2) => recycle.
	feed3 := feedSnapshot(t, 3, "airport", row("airport", "active",
		`{"iot":{"enabled":true,"deviceTypes":[{"type":"train","count":2,"metrics":[{"name":"iot.train.speed","unit":"km/h","min":0,"max":100,"pattern":"steady"}]}]}}`))
	feed3.PollOnce()
	if !m.SyncFromFeed(feed3) {
		t.Error("an iot-section change must recycle devices")
	}
	if got := len(m.ListDevices("airport", "")); got != 2 {
		t.Errorf("airport devices after iot change: got %d want 2", got)
	}
	m.StopAll()
}
