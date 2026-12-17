// Package fleet owns the in-memory device population: spawning/removing
// devices (with parent/child hierarchy), and the per-device tick loop that
// mutates metric values and emits them as OTel gauges (plus occasional log
// lines), applying any active fault gate along the way.
//
// Phase 3 (FR-4.3/FR-4.6/FR-5.5): device populations are keyed by industry.
// The mounted iot-config.json seeds the install-time industry at boot; the
// demo-config feed (DEMO_CONTROL_URL) then owns the industry set -- each
// loaded industry contributes its own fleet shape, removal-state rows stop
// within one poll, and device IDs carry a per-industry namespace
// ({industry}:{type}-{seq}) so populations cannot collide by construction.
package fleet

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"math/rand"
	"sort"
	"strings"
	"sync"
	"time"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	otelmetric "go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/trace"

	"github.com/meridian/iot-simulator/internal/config"
	"github.com/meridian/iot-simulator/internal/faultagent"
	"github.com/meridian/iot-simulator/internal/faultgate"
	"github.com/meridian/iot-simulator/internal/industryctx"
	"github.com/meridian/iot-simulator/internal/industryfeed"
	"github.com/meridian/iot-simulator/internal/pattern"
	"github.com/meridian/iot-simulator/internal/telemetry"
)

// industryFleet is one industry's device-population state: the configured
// shape, per-type sequence counters, and the live devices index. Fleet objects
// are created once per industry and then mutated in place (never swapped), so
// device goroutines always register against the current object.
type industryFleet struct {
	deviceTypes   []config.DeviceType // declared order, for the admin API
	topTypes      map[string]config.DeviceType
	childTypes    map[string]map[string]config.ChildDeviceType
	seq           map[string]int
	devices       map[string]*Device
	childrenOf    map[string][]string
	defaultTickMs int
	iotSig        []byte // canonical iot-section signature (F3.3 change detection)
}

func newIndustryFleet(cfg *config.Config) *industryFleet {
	return &industryFleet{
		topTypes:      make(map[string]config.DeviceType),
		childTypes:    make(map[string]map[string]config.ChildDeviceType),
		seq:           make(map[string]int),
		devices:       make(map[string]*Device),
		childrenOf:    make(map[string][]string),
		defaultTickMs: cfg.EffectiveTickIntervalMs(0),
	}
}

// setConfig replaces the fleet's declared shape (feed-driven config change).
// The caller holds m.mu.
func (f *industryFleet) setConfig(cfg *config.Config) {
	f.deviceTypes = append([]config.DeviceType(nil), cfg.DeviceTypes...)
	f.topTypes = make(map[string]config.DeviceType, len(cfg.DeviceTypes))
	f.childTypes = make(map[string]map[string]config.ChildDeviceType, len(cfg.DeviceTypes))
	f.seq = make(map[string]int)
	f.defaultTickMs = cfg.EffectiveTickIntervalMs(0)
	f.iotSig = iotSignature(cfg)
	for _, dt := range cfg.DeviceTypes {
		f.topTypes[dt.Type] = dt
		children := make(map[string]config.ChildDeviceType, len(dt.Children))
		for _, c := range dt.Children {
			children[c.Type] = c
		}
		f.childTypes[dt.Type] = children
	}
}

// iotSignature is the canonical change-detection key for one fleet (F3.3):
// the marshalled iot section -- exactly what devices consume. Devices restart
// only when this changes, so a replace that alters a non-iot part of the
// config block (display name, terminology, ...) no longer needlessly recycles
// the whole population. Go's json.Marshal is deterministic for a given value
// (struct fields in declaration order, map keys sorted), so identical iot
// sections always produce identical signatures.
func iotSignature(cfg *config.Config) []byte {
	b, err := json.Marshal(cfg)
	if err != nil {
		return nil
	}
	return b
}

// Manager owns and coordinates every device goroutine, keyed by industry.
type Manager struct {
	mu sync.Mutex

	fleets       map[string]*industryFleet
	feedSeen     map[string]bool // industries the feed has served (non-removal)
	bootIndustry string          // INDUSTRY_ID env (install-time fallback)
	feedDefault  string          // feed default_industry_id (runtime, wins when set)
	feedVersion  int64

	gates       *faultgate.Registry
	faults      *faultagent.Agent // iot_anomaly specs pushed by demo-control-api (may be nil)
	instruments *telemetry.Instruments
	logs        *telemetry.LogEmitter
}

func NewManager(gates *faultgate.Registry, faults *faultagent.Agent, instruments *telemetry.Instruments, logs *telemetry.LogEmitter) *Manager {
	return &Manager{
		fleets:      make(map[string]*industryFleet),
		feedSeen:    make(map[string]bool),
		gates:       gates,
		faults:      faults,
		instruments: instruments,
		logs:        logs,
	}
}

// SetBootIndustry records the install-time industry (INDUSTRY_ID env). It is
// the fallback for requests without an industry header until the feed supplies
// a runtime default (the feed's default_industry_id wins once loaded).
func (m *Manager) SetBootIndustry(id string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.bootIndustry = strings.TrimSpace(id)
}

// DefaultIndustry is the industry admin operations resolve to when a request
// carries no X-Meridian-Industry header: the feed's runtime default when one
// has loaded, else the install-time industry, else "" (degenerate state).
func (m *Manager) DefaultIndustry() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.feedDefault != "" {
		return m.feedDefault
	}
	return m.bootIndustry
}

// SeedIndustry installs the boot file's fleet under the given industry
// (FR-4.6 boot seed: the mounted iot-config.json is the install-time
// industry's bootstrap/fallback). Must be called before the feed poller starts
// (main wires this at boot). The boot industry is registered as feed-managed
// (feedSeen) from here on: when the feed stops serving it (row removed, or the
// id no longer exists at all), SyncFromFeed's stop loop retires the fleet within
// one poll (FR-6.6/AC-6) -- a removed install industry must not regenerate
// forever just because it was seeded from the mounted file.
func (m *Manager) SeedIndustry(industry string, cfg *config.Config) {
	if cfg == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	fleet := newIndustryFleet(cfg)
	fleet.setConfig(cfg)
	m.fleets[industry] = fleet
	m.feedSeen[industry] = true
}

// Initialize spawns the boot population for every seeded industry. Call once
// at boot, before the feed poller starts.
func (m *Manager) Initialize(ctx context.Context) {
	m.mu.Lock()
	industries := make([]string, 0, len(m.fleets))
	for id := range m.fleets {
		industries = append(industries, id)
	}
	m.mu.Unlock()
	sort.Strings(industries)
	for _, id := range industries {
		m.spawnPopulation(ctx, id)
	}
}

// SyncFromFeed mirrors the feed when its version changed (FR-4.4): industries
// whose config bytes changed respawn to the new shape, removal-state rows stop
// within one poll (FR-6.6/AC-6), and a per-industry parse failure keeps that
// industry's last-good definitions (FR-4.6). Returns true when the loaded set
// changed. An empty/failed poll keeps the boot seed.
func (m *Manager) SyncFromFeed(feed *industryfeed.Feed) bool {
	snap := feed.Snapshot()
	m.mu.Lock()
	if snap.Version() == m.feedVersion {
		m.mu.Unlock()
		return false
	}
	m.feedVersion = snap.Version()
	if snap.Version() <= 0 && len(snap.Industries()) == 0 {
		m.mu.Unlock()
		return false // demo-control has no configs yet (or is unreachable): keep the seed
	}
	if def := strings.TrimSpace(snap.DefaultIndustryID()); def != "" {
		m.feedDefault = def
	}
	entries := snap.Industries()

	// Industries the feed previously served but no longer serves as an active
	// row (removed, or now removal-state) stop generating within one poll.
	stopped := false
	for id := range m.feedSeen {
		entry, ok := entries[id]
		if !ok || isRemovalState(entry.Status) {
			m.stopIndustryLocked(id)
			m.gates.PurgeIndustry(id) // F3.2: a re-uploaded id starts clean
			delete(m.feedSeen, id)
			stopped = true
		}
	}

	var respawn []string
	for id, entry := range entries {
		if isRemovalState(entry.Status) {
			continue
		}
		m.feedSeen[id] = true
		fleet := m.ensureFleetLocked(id)
		cfg, err := config.FromIndustryBlock(entry.Config)
		if err != nil {
			log.Printf("[feed] industry %q iot config rejected (previous definitions kept): %v", id, err)
			continue // per-industry last-known-good
		}
		// F3.3: recycle the population only when the iot section -- the sole
		// part devices consume -- actually changed. Keying on the canonical
		// iot signature (not the whole config block's bytes) means a replace
		// that touches only a non-iot field no longer restarts every device.
		if bytes.Equal(fleet.iotSig, iotSignature(cfg)) {
			continue // iot section unchanged: keep the running population
		}
		fleet.setConfig(cfg)
		m.stopDevicesLocked(fleet)
		respawn = append(respawn, id)
	}
	m.mu.Unlock()

	sort.Strings(respawn)
	for _, id := range respawn {
		m.spawnPopulation(context.Background(), id)
	}
	return len(respawn) > 0 || stopped
}

func isRemovalState(status string) bool {
	return status == "removing" || status == "removal_failed"
}

func (m *Manager) ensureFleetLocked(industry string) *industryFleet {
	if fleet, ok := m.fleets[industry]; ok {
		return fleet
	}
	fleet := newIndustryFleet(&config.Config{})
	m.fleets[industry] = fleet
	return fleet
}

// stopIndustryLocked cancels every device of one industry and forgets its
// shape. The caller holds m.mu.
func (m *Manager) stopIndustryLocked(industry string) {
	if fleet, ok := m.fleets[industry]; ok {
		m.stopDevicesLocked(fleet)
		delete(m.fleets, industry)
	}
}

// stopDevicesLocked cancels every device goroutine of one fleet. The caller
// holds m.mu.
func (m *Manager) stopDevicesLocked(fleet *industryFleet) {
	for _, d := range fleet.devices {
		if d.cancel != nil {
			d.cancel()
		}
	}
	fleet.devices = make(map[string]*Device)
	fleet.childrenOf = make(map[string][]string)
}

// spawnPopulation starts the configured devices for one industry: Count
// instances per top-level type (each with its configured children), matching
// the pre-Phase-3 boot semantics.
func (m *Manager) spawnPopulation(ctx context.Context, industry string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	fleet, ok := m.fleets[industry]
	if !ok {
		return
	}
	for _, dt := range fleet.deviceTypes {
		for i := 0; i < dt.Count; i++ {
			m.spawnTopLocked(ctx, industry, fleet, dt)
		}
	}
}

func (m *Manager) spawnTopLocked(ctx context.Context, industry string, fleet *industryFleet, dt config.DeviceType) *Device {
	d := m.newDeviceLocked(industry, fleet, dt.Type, "", dt.Metrics, dt.Logs, dt.TickIntervalMs)
	if len(dt.Zones) > 0 {
		d.Zone = dt.Zones[(d.seq-1)%len(dt.Zones)]
	}
	m.registerLocked(fleet, d)
	m.startTicking(ctx, d)

	for _, child := range dt.Children {
		for i := 0; i < child.CountPerParent; i++ {
			m.spawnChildLocked(ctx, industry, fleet, child, d.ID, d.Zone)
		}
	}
	return d
}

func (m *Manager) spawnChildLocked(ctx context.Context, industry string, fleet *industryFleet, ct config.ChildDeviceType, parentID, zone string) *Device {
	d := m.newDeviceLocked(industry, fleet, ct.Type, parentID, ct.Metrics, ct.Logs, ct.TickIntervalMs)
	d.Zone = zone
	m.registerLocked(fleet, d)
	m.startTicking(ctx, d)
	return d
}

// newDeviceLocked builds (but does not register) one device. The caller holds m.mu.
func (m *Manager) newDeviceLocked(industry string, fleet *industryFleet, deviceType, parentID string, metrics []config.Metric, logCfg *config.LogConfig, tickOverrideMs int) *Device {
	fleet.seq[deviceType]++
	n := fleet.seq[deviceType]

	tickMs := fleet.defaultTickMs
	if tickOverrideMs > 0 {
		tickMs = tickOverrideMs
	}

	d := &Device{
		ID:             deviceID(industry, deviceType, n),
		Industry:       industry,
		Type:           deviceType,
		ParentID:       parentID,
		seq:            n,
		CreatedAt:      time.Now(),
		metrics:        metrics,
		logCfg:         logCfg,
		tickIntervalMs: tickMs,
		values:         make(map[string]float64, len(metrics)),
	}
	for _, metricDef := range metrics {
		d.values[metricDef.Name] = pattern.Seed(metricDef.Pattern, metricDef.Min, metricDef.Max, metricDef.PeriodSeconds)
	}
	return d
}

func (m *Manager) registerLocked(fleet *industryFleet, d *Device) {
	fleet.devices[d.ID] = d
	if d.ParentID != "" {
		fleet.childrenOf[d.ParentID] = append(fleet.childrenOf[d.ParentID], d.ID)
	}
}

func (m *Manager) startTicking(parentCtx context.Context, d *Device) {
	// The device's tick loop must outlive whatever request happened to spawn
	// it: an admin-API POST /api/v1/iot/devices handler's ctx is cancelled the
	// moment the HTTP response is sent, which would silently stop the new
	// device's emitter. WithoutCancel detaches from the parent's cancellation
	// (values still propagate); the device is stopped explicitly via its stored
	// cancel (StopAll / RemoveDevice / stopIndustryLocked). Boot devices are
	// likewise stopped by StopAll on shutdown, not by the signal ctx.
	ctx, cancel := context.WithCancel(context.WithoutCancel(parentCtx))
	d.cancel = cancel
	go m.runDevice(ctx, d)
}

// runDevice is the per-device goroutine: staggers its first tick (to avoid a
// thundering herd), then emits on its own ticker until cancelled.
func (m *Manager) runDevice(ctx context.Context, d *Device) {
	jitter := time.Duration(rand.Intn(5000)) * time.Millisecond
	select {
	case <-time.After(jitter):
	case <-ctx.Done():
		return
	}

	ticker := time.NewTicker(time.Duration(d.tickIntervalMs) * time.Millisecond)
	defer ticker.Stop()

	tracer := otel.Tracer("iot-simulator")

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.tick(ctx, tracer, d)
		}
	}
}

func (m *Manager) tick(ctx context.Context, tracer trace.Tracer, d *Device) {
	spanCtx, span := tracer.Start(ctx, "device.telemetry.emit")
	defer span.End()
	span.SetAttributes(
		attribute.String("device.id", d.ID),
		attribute.String("device.type", d.Type),
	)
	if d.Industry != "" {
		span.SetAttributes(attribute.String("meridian.industry", d.Industry))
	}
	if d.ParentID != "" {
		span.SetAttributes(attribute.String("device.parent_id", d.ParentID))
	}

	elapsed := time.Since(d.CreatedAt).Seconds()
	gate, hasGate := m.gates.Get(d.Industry, d.Type)
	var anomalies []faultagent.Spec
	if m.faults != nil {
		anomalies = m.faults.IotAnomalies(d.Type)
	}

	metricAttrs := []attribute.KeyValue{
		attribute.String("device.id", d.ID),
		attribute.String("device.type", d.Type),
	}
	if d.Industry != "" {
		metricAttrs = append(metricAttrs, attribute.String("meridian.industry", d.Industry))
	}
	attrs := otelmetric.WithAttributes(metricAttrs...)

	for _, metricDef := range d.metrics {
		current := d.getValue(metricDef.Name)
		next := pattern.Next(metricDef.Pattern, current, metricDef.Min, metricDef.Max, metricDef.PeriodSeconds, elapsed)
		if hasGate && gate.Applies(metricDef.Name, rand.Float64()) {
			next = gate.Apply(next)
		}
		// iot_anomaly faults (uniform fault agent): per device, per metric, per tick.
		for _, a := range anomalies {
			if faultagent.AppliesToMetric(a, metricDef.Name) {
				next = faultagent.ApplyMagnitude(a, next)
			}
		}
		d.setValue(metricDef.Name, next)

		if g, ok := m.instruments.Gauge(metricDef.Name, metricDef.Unit); ok {
			g.Record(spanCtx, next, attrs)
		}
	}

	if d.logCfg != nil && len(d.logCfg.Messages) > 0 && rand.Float64() < d.logCfg.EmitProbabilityPerTick {
		msg := d.logCfg.Messages[rand.Intn(len(d.logCfg.Messages))]
		m.logs.Emit(spanCtx, msg.Level, msg.Template, d.ID, d.Type, d.ParentID, d.Industry)
	}
}

// deviceID builds the per-industry-namespaced device ID (FR-5.5 principle:
// collision-proof by construction). The degenerate "" industry keeps the
// legacy unnamespaced shape.
func deviceID(industry, deviceType string, seq int) string {
	if industry == "" {
		return fmt.Sprintf("%s-%03d", deviceType, seq)
	}
	return fmt.Sprintf("%s:%s-%03d", industry, deviceType, seq)
}

// AddDevices spawns `count` new devices. If parentID is empty, deviceType
// must be a configured top-level type of the resolved industry, and each new
// instance also spawns its configured children (per their countPerParent). If
// parentID is set, deviceType must be a configured child type of that parent's
// device type -- the new children join the PARENT's industry (hierarchy
// integrity wins over the request header).
func (m *Manager) AddDevices(ctx context.Context, deviceType string, count int, parentID string) ([]Snapshot, error) {
	if count <= 0 {
		return nil, fmt.Errorf("count must be positive")
	}

	industry := m.ResolveIndustry(ctx)
	if parentID != "" {
		parentIndustry, ok := m.findDeviceIndustry(parentID)
		if !ok {
			return nil, fmt.Errorf("parent device %q not found", parentID)
		}
		industry = parentIndustry
	}
	// F3.1: reject ids this manager does not serve. Without this a stray or
	// typo'd X-Meridian-Industry header (only reachable on a direct in-cluster
	// call -- the gateway 400s unknown industries at the edge) would
	// materialize a phantom fleet the feed never retires.
	if !m.servesIndustry(industry) {
		return nil, fmt.Errorf("unknown industry %q", industry)
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	fleet := m.ensureFleetLocked(industry)

	if parentID != "" {
		parent, ok := fleet.devices[parentID]
		if !ok {
			return nil, fmt.Errorf("parent device %q not found", parentID)
		}
		ct, ok := fleet.childTypes[parent.Type][deviceType]
		if !ok {
			return nil, fmt.Errorf("%q is not a configured child type of %q", deviceType, parent.Type)
		}
		out := make([]Snapshot, 0, count)
		for i := 0; i < count; i++ {
			d := m.spawnChildLocked(ctx, industry, fleet, ct, parentID, parent.Zone)
			out = append(out, d.Snapshot())
		}
		return out, nil
	}

	dt, ok := fleet.topTypes[deviceType]
	if !ok {
		return nil, fmt.Errorf("%q is not a configured device type", deviceType)
	}
	out := make([]Snapshot, 0, count)
	for i := 0; i < count; i++ {
		d := m.spawnTopLocked(ctx, industry, fleet, dt)
		out = append(out, d.Snapshot())
		out = append(out, m.childSnapshotsLocked(fleet, d.ID)...)
	}
	return out, nil
}

func (m *Manager) childSnapshotsLocked(fleet *industryFleet, parentID string) []Snapshot {
	ids := append([]string(nil), fleet.childrenOf[parentID]...)
	out := make([]Snapshot, 0, len(ids))
	for _, id := range ids {
		if d, ok := fleet.devices[id]; ok {
			out = append(out, d.Snapshot())
		}
	}
	return out
}

// findDeviceIndustry locates a device by ID across industries. The caller holds m.mu.
func (m *Manager) findDeviceIndustryLocked(id string) (string, bool) {
	for industry, fleet := range m.fleets {
		if _, ok := fleet.devices[id]; ok {
			return industry, true
		}
	}
	return "", false
}

func (m *Manager) findDeviceIndustry(id string) (string, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.findDeviceIndustryLocked(id)
}

// ResolveIndustry maps a request context to its industry: the X-Meridian-Industry
// header (via industryctx middleware) when present, else the resolved default.
func (m *Manager) ResolveIndustry(ctx context.Context) string {
	if id := industryctx.Current(ctx); id != "" {
		return id
	}
	return m.DefaultIndustry()
}

// servesIndustry reports whether id is an industry this manager actually serves:
// the boot industry, the feed's declared default, any industry the feed has
// delivered, or the degenerate "" default. Unknown ids are rejected at the door
// (F3.1) so a stray header cannot materialize a phantom fleet the feed will
// never retire. The degenerate "" is always served -- it is the fallback when
// no boot industry and no feed exist, and device adds there fail on the
// configured-type check exactly as before.
func (m *Manager) servesIndustry(id string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if id == "" {
		return true
	}
	if m.bootIndustry != "" && id == m.bootIndustry {
		return true
	}
	if m.feedDefault != "" && id == m.feedDefault {
		return true
	}
	return m.feedSeen[id]
}

// RemoveDevice stops and removes a device by ID. Device IDs are globally unique
// (per-industry namespaces), so the lookup is exact and cross-industry safe.
func (m *Manager) RemoveDevice(id string) error {
	m.mu.Lock()
	industry, ok := m.findDeviceIndustryLocked(id)
	if !ok {
		m.mu.Unlock()
		return fmt.Errorf("device %q not found", id)
	}
	fleet := m.fleets[industry]
	d, found := fleet.devices[id]
	children := append([]string(nil), fleet.childrenOf[id]...)
	delete(fleet.devices, id)
	delete(fleet.childrenOf, id)
	if found && d.ParentID != "" {
		siblings := fleet.childrenOf[d.ParentID]
		for i, sid := range siblings {
			if sid == id {
				fleet.childrenOf[d.ParentID] = append(siblings[:i], siblings[i+1:]...)
				break
			}
		}
	}
	m.mu.Unlock()

	if d != nil && d.cancel != nil {
		d.cancel()
	}
	for _, cid := range children {
		_ = m.RemoveDevice(cid) // best-effort cascade
	}
	return nil
}

// ListDevices returns a snapshot of one industry's devices, optionally filtered by type.
func (m *Manager) ListDevices(industry, typeFilter string) []Snapshot {
	m.mu.Lock()
	defer m.mu.Unlock()
	fleet, ok := m.fleets[industry]
	if !ok {
		return nil
	}
	out := make([]Snapshot, 0, len(fleet.devices))
	for _, d := range fleet.devices {
		if typeFilter != "" && d.Type != typeFilter {
			continue
		}
		out = append(out, d.Snapshot())
	}
	return out
}

// DeviceTypes returns the configured fleet shape for one industry (declared order).
func (m *Manager) DeviceTypes(industry string) []config.DeviceType {
	m.mu.Lock()
	defer m.mu.Unlock()
	fleet, ok := m.fleets[industry]
	if !ok {
		return nil
	}
	return append([]config.DeviceType(nil), fleet.deviceTypes...)
}

// Industries lists every industry with a live fleet, sorted (for logs/health).
func (m *Manager) Industries() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]string, 0, len(m.fleets))
	for id := range m.fleets {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

// StopAll cancels every device goroutine.
func (m *Manager) StopAll() {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, fleet := range m.fleets {
		for _, d := range fleet.devices {
			if d.cancel != nil {
				d.cancel()
			}
		}
	}
}
