// movement-service is the fast, dedicated tick that turns each entity's
// real backend state/timing into a scene coordinate (see internal/position).
// Deliberately its own process, separate from entity-engine's heavier
// transactional business tick: a tight, jitter-free cadence for "smooth
// continuous glide" shouldn't compete with entity-engine's GC/connection-pool
// pressure -- and Go is already this codebase's language for tick-driven
// simulators (iot-simulator), so this keeps to that precedent.
//
// Phase 2 (FR-4.3/FR-4.7): the entity geometry config is per industry. The
// mounted entity-config.json seeds the install-time industry at boot (FR-4.6);
// the demo-config feed (DEMO_CONTROL_URL) then owns the industry set -- each
// loaded industry contributes its own entity definitions, removal-state rows
// stop tracking within one poll (AC-6), and every entity row is resolved
// against its own industry's config (FR-5.3).
package main

import (
	"database/sql"
	"log"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/meridian/movement-service/internal/config"
	"github.com/meridian/movement-service/internal/db"
	"github.com/meridian/movement-service/internal/faultagent"
	"github.com/meridian/movement-service/internal/industryfeed"
	"github.com/meridian/movement-service/internal/position"
)

func getEnv(key, defaultValue string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return defaultValue
}

// industryRegistry holds industry -> entityType -> movable config, swapped
// atomically when the feed's version changes (FR-4.4: one immutable snapshot
// per tick). Removal-state industries drop out within one poll (FR-6.6/AC-6).
type industryRegistry struct {
	mu         sync.RWMutex
	byIndustry map[string]map[string]config.MovableEntity
	types      []string
	version    int64
}

func newIndustryRegistry() *industryRegistry {
	return &industryRegistry{byIndustry: map[string]map[string]config.MovableEntity{}, version: -1}
}

// seed installs the file-loaded config under the install-time industry (FR-4.6
// boot seed). Called once at startup; the feed takes over from there.
func (r *industryRegistry) seed(industryID string, entities map[string]config.MovableEntity) {
	if industryID == "" || len(entities) == 0 {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.byIndustry[industryID] = entities
	r.rebuildTypesLocked()
}

// syncFromFeed mirrors the feed when its version changed; true when the loaded
// set changed. A failed/empty poll keeps the last good set (FR-4.6).
func (r *industryRegistry) syncFromFeed(feed *industryfeed.Feed) bool {
	snap := feed.Snapshot()
	r.mu.Lock()
	defer r.mu.Unlock()
	if snap.Version() == r.version {
		return false
	}
	r.version = snap.Version()
	if snap.Version() <= 0 && len(snap.Industries()) == 0 {
		return false // demo-control has no configs yet (or is unreachable): keep the seed
	}
	fresh := make(map[string]map[string]config.MovableEntity, len(snap.Industries()))
	for id, entry := range snap.Industries() {
		if isRemovalState(entry.Status) {
			continue // FR-6.6: a removed industry stops tracking within one poll
		}
		entities, err := config.FromIndustryBlock(entry.Config)
		if err != nil {
			log.Printf("[feed] industry %q config rejected (previous definitions kept): %v", id, err)
			if prev, ok := r.byIndustry[id]; ok {
				fresh[id] = prev // per-industry last-known-good
			}
			continue
		}
		fresh[id] = entities
	}
	r.byIndustry = fresh
	r.rebuildTypesLocked()
	return true
}

func isRemovalState(status string) bool {
	return status == "removing" || status == "removal_failed"
}

func (r *industryRegistry) rebuildTypesLocked() {
	seen := map[string]bool{}
	for _, entities := range r.byIndustry {
		for t := range entities {
			seen[t] = true
		}
	}
	types := make([]string, 0, len(seen))
	for t := range seen {
		types = append(types, t)
	}
	sort.Strings(types)
	r.types = types
}

// entitiesFor resolves one row's config: its own industry's definitions win
// (FR-5.3). Unknown industry or type = no geometry = the row is not tracked.
func (r *industryRegistry) entitiesFor(industryID, entityType string) (config.MovableEntity, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	entities, ok := r.byIndustry[industryID]
	if !ok {
		return config.MovableEntity{}, false
	}
	e, ok := entities[entityType]
	return e, ok
}

func (r *industryRegistry) entityTypes() []string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]string, len(r.types))
	copy(out, r.types)
	return out
}

func (r *industryRegistry) loadedIndustries() []string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]string, 0, len(r.byIndustry))
	for id := range r.byIndustry {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

func main() {
	dbHost := getEnv("DB_HOST", "postgresql")
	dbPort := getEnv("DB_PORT", "5432")
	dbName := getEnv("DB_NAME", "meridian")
	dbUser := getEnv("DB_USER", "meridian")
	dbPassword := getEnv("DB_PASSWORD", "meridian")
	configPath := getEnv("ENTITY_CONFIG_PATH", "/etc/meridian/entity-config.json")
	healthPort := getEnv("HEALTH_PORT", "8095")
	tickMs, err := strconv.Atoi(getEnv("MOVEMENT_TICK_MS", "2000"))
	if err != nil || tickMs <= 0 {
		tickMs = 2000
	}

	registry := newIndustryRegistry()
	fileEntities, err := config.Load(configPath)
	if err != nil {
		log.Printf("[main] warning: could not load entity config at %s: %v -- tracking no entity types", configPath, err)
	}
	registry.seed(getEnv("INDUSTRY_ID", ""), fileEntities)

	var feed *industryfeed.Feed
	if demoControlURL := strings.TrimSpace(getEnv("DEMO_CONTROL_URL", "")); demoControlURL != "" {
		feed = industryfeed.New(industryfeed.HTTPFetcher(demoControlURL+"/internal/industries"), 10_000)
		feed.Start()
		log.Printf("[main] industry config feed polling %s/internal/industries every 10 s", demoControlURL)
	} else {
		log.Printf("[main] DEMO_CONTROL_URL unset -- file-config-only mode (single industry)")
	}
	log.Printf("[main] movement-service started, tracking industries: %v", registry.loadedIndustries())
	defer func() {
		if feed != nil {
			feed.Close()
		}
	}()

	sqlDB, err := db.Open(dbHost, dbPort, dbUser, dbPassword, dbName)
	if err != nil {
		log.Fatalf("[main] could not open database: %v", err)
	}
	defer sqlDB.Close()

	go startHealthServer(healthPort)

	ticker := time.NewTicker(time.Duration(tickMs) * time.Millisecond)
	defer ticker.Stop()
	for range ticker.C {
		if feed != nil && registry.syncFromFeed(feed) {
			log.Printf("[feed] industry set changed -- tracking industries: %v, types: %v",
				registry.loadedIndustries(), registry.entityTypes())
		}
		runTick(sqlDB, registry)
	}
}

func runTick(sqlDB *sql.DB, registry *industryRegistry) {
	entityTypes := registry.entityTypes()
	if len(entityTypes) == 0 {
		return
	}
	rows, err := db.FetchActive(sqlDB, entityTypes)
	if err != nil {
		log.Printf("[tick] fetch failed: %v", err)
		return
	}
	now := time.Now()
	for _, r := range rows {
		entity, ok := registry.entitiesFor(r.IndustryID, r.EntityType)
		if !ok {
			continue
		}

		path := entity.PathFor(r.State, r.Field(entity.PathField))
		if len(path) == 0 {
			continue
		}

		wp, ok := position.ComputeOn(entity, path, r.StateEnteredAt, r.NextTransitionAt, now)
		if !ok {
			continue
		}
		var pathPoints []float64
		for _, p := range path {
			pathPoints = append(pathPoints, p.X, p.Y)
		}

		tx, ty := wp.X, wp.Y
		if len(path) > 1 && r.NextTransitionAt != nil {
			totalSeconds := r.NextTransitionAt.Sub(r.StateEnteredAt).Seconds()
			if totalSeconds > 0 {
				frac := (float64(time.Now().Sub(r.StateEnteredAt).Seconds()) / totalSeconds)
				segIdx := int(frac * float64(len(path)-1))
				if segIdx < len(path)-1 {
					nextPt := path[segIdx+1]
					tx, ty = nextPt.X, nextPt.Y
				} else {
					tx, ty = path[len(path)-1].X, path[len(path)-1].Y
				}
			}
		}

		if err := db.UpdatePosition(sqlDB, r.ID, wp.X, wp.Y, tx, ty, pathPoints); err != nil {
			log.Printf("[tick] position update failed for id=%s industry=%s: %v", r.ID, r.IndustryID, err)
		}
	}
}

func startHealthServer(port string) {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})
	// Uniform fault agent (libs/fault-agent): /admin/faults on the existing port.
	agent := faultagent.New("movement-service")
	log.Printf("[health] listening on :%s", port)
	if err := http.ListenAndServe(":"+port, agent.Middleware(mux)); err != nil {
		log.Printf("[health] server error: %v", err)
	}
}