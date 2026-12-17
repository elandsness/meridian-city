// iot-simulator generates the fake IoT device fleet (metrics, logs, faults)
// for the Meridian demo platform.
//
// Phase 3 (FR-4.3/FR-4.6): the fleet is per industry. The mounted
// iot-config.json seeds the install-time industry (INDUSTRY_ID) at boot;
// the demo-config feed (DEMO_CONTROL_URL) then owns the industry set -- each
// loaded industry contributes its own device population, removal-state rows
// stop within one poll (AC-6), and device IDs are per-industry-namespaced
// (FR-5.5 principle: collision-proof by construction).
package main

import (
	"context"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/meridian/iot-simulator/internal/admin"
	"github.com/meridian/iot-simulator/internal/config"
	"github.com/meridian/iot-simulator/internal/faultagent"
	"github.com/meridian/iot-simulator/internal/faultgate"
	"github.com/meridian/iot-simulator/internal/fleet"
	"github.com/meridian/iot-simulator/internal/industryfeed"
	"github.com/meridian/iot-simulator/internal/telemetry"
)

func main() {
	configPath := envStr("IOT_CONFIG_PATH", "/etc/meridian/iot-config.json")
	otlpEndpoint := envStr("OTLP_ENDPOINT", "otel-collector:4317")
	adminPort := envStr("ADMIN_PORT", "8088")
	industryID := strings.TrimSpace(envStr("INDUSTRY_ID", ""))

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	cfg, err := config.Load(configPath)
	if err != nil {
		log.Fatalf("iot-simulator: failed to load config %q: %v", configPath, err)
	}
	if !cfg.Enabled {
		log.Printf("iot-simulator: industry.iot.enabled is false (or config %q is absent) — no devices to simulate, serving /health only", configPath)
	}

	// Initialise OTel — non-fatal if endpoint is unreachable at startup.
	shutdown, err := telemetry.InitOTel(ctx, otlpEndpoint)
	if err != nil {
		log.Printf("WARNING: OTel init error: %v — continuing without telemetry export", err)
		shutdown = func(context.Context) error { return nil }
	}
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := shutdown(shutCtx); err != nil {
			log.Printf("WARNING: OTel shutdown: %v", err)
		}
	}()

	instruments, err := telemetry.NewInstruments(metricUnits(cfg))
	if err != nil {
		log.Fatalf("iot-simulator: failed to create OTel instruments: %v", err)
	}
	logEmitter := telemetry.NewLogEmitter()
	gates := faultgate.NewRegistry()
	// Uniform fault agent (libs/fault-agent): /admin/faults, HTTP faults, iot_anomaly.
	faults := faultagent.New("iot-simulator", "iot_anomaly")

	mgr := fleet.NewManager(gates, faults, instruments, logEmitter)
	mgr.SetBootIndustry(industryID)
	if industryID != "" {
		mgr.SeedIndustry(industryID, cfg)
	}
	mgr.Initialize(ctx)
	defer mgr.StopAll()

	// FR-4.4: the demo-config feed owns the industry set at runtime. Without
	// DEMO_CONTROL_URL the service stays in file-config-only mode (single
	// industry), which is also the degenerate state where INDUSTRY_ID is unset.
	var feed *industryfeed.Feed
	if demoControlURL := strings.TrimSpace(envStr("DEMO_CONTROL_URL", "")); demoControlURL != "" {
		feed = industryfeed.New(industryfeed.HTTPFetcher(demoControlURL+"/internal/industries"), 10_000)
		feed.Start()
		log.Printf("[main] industry config feed polling %s/internal/industries every 10 s", demoControlURL)
		go feedSyncLoop(ctx, feed, mgr)
	} else {
		log.Printf("[main] DEMO_CONTROL_URL unset -- file-config-only mode (single industry)")
	}

	adminSrv := admin.NewServer(mgr, gates, faults, adminPort)
	srvErr := make(chan error, 1)
	go func() {
		srvErr <- adminSrv.Start(ctx)
	}()

	bootIndustries := mgr.Industries()
	log.Printf("iot-simulator started (industry=%q device_types=%d industries=%v endpoint=%s config=%s)",
		industryID, len(cfg.DeviceTypes), bootIndustries, otlpEndpoint, configPath)

	select {
	case <-ctx.Done():
		log.Println("iot-simulator: shutting down (signal received)")
		if feed != nil {
			feed.Close()
		}
	case err := <-srvErr:
		if err != nil {
			log.Printf("iot-simulator: admin server error: %v", err)
		}
		if feed != nil {
			feed.Close()
		}
	}
}

// feedSyncLoop mirrors the demo-config feed into the fleet manager every poll
// interval (FR-4.4). iot-simulator has no global tick loop of its own (devices
// tick individually), so this small goroutine owns the sync cadence.
func feedSyncLoop(ctx context.Context, feed *industryfeed.Feed, mgr *fleet.Manager) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if mgr.SyncFromFeed(feed) {
				log.Printf("[feed] industry set changed -- tracking industries: %v", mgr.Industries())
			}
		}
	}
}

// metricUnits collects every unique metric name -> unit across all top-level
// and child device types, for one-time OTel instrument creation. Feed-loaded
// industries may introduce metric names absent from the boot config; the
// instruments registry creates those lazily.
func metricUnits(cfg *config.Config) map[string]string {
	units := make(map[string]string)
	for _, dt := range cfg.DeviceTypes {
		for _, m := range dt.Metrics {
			units[m.Name] = m.Unit
		}
		for _, child := range dt.Children {
			for _, m := range child.Metrics {
				units[m.Name] = m.Unit
			}
		}
	}
	return units
}

func envStr(key, defaultVal string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return defaultVal
}
