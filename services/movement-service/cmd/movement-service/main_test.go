package main

import (
	"strconv"
	"strings"
	"testing"

	"github.com/meridian/movement-service/internal/config"
	"github.com/meridian/movement-service/internal/industryfeed"
)

// FR-4.3/4.4/4.6 + AC-6: the movement registry follows the demo-config feed --
// version-gated swaps, removal-state rows drop out within one poll, and a
// per-industry parse failure keeps that industry's last-good definitions.

func page(t *testing.T, version int, rows ...string) *industryfeed.Feed {
	t.Helper()
	body := `{"config_version": ` + strconv.Itoa(version) + `, "default_industry_id": "city", "industries": [` + strings.Join(rows, ",") + `]}`
	snap, err := industryfeed.ParsePage([]byte(body))
	if err != nil {
		t.Fatalf("parse page: %v", err)
	}
	feed := industryfeed.New(industryfeed.FetcherFunc(func(int64) (*industryfeed.Snapshot, error) {
		return snap, nil
	}), 60_000)
	feed.PollOnce() // load the controlled snapshot synchronously
	return feed
}

func row(id, status string) string {
	return `{"industry_id": "` + id + `", "is_default": false, "status": "` + status +
		`", "config": {"entities": {"probe": {"computed": {"position": {"waypoints": {"a": [{"x":0,"y":0}]}}}}}}}`
}

func TestRegistryFollowsTheFeed(t *testing.T) {
	reg := newIndustryRegistry()
	fileEntities := map[string]config.MovableEntity{"file_type": {}}
	reg.seed("city", fileEntities)
	loaded := reg.loadedIndustries()
	if len(loaded) != 1 || loaded[0] != "city" {
		t.Fatalf("seeded industries = %v", loaded)
	}

	// v1 adds an industry.
	feed := page(t, 1, row("ship", "active"))
	if !reg.syncFromFeed(feed) {
		t.Fatal("first sync must report a change")
	}
	if reg.syncFromFeed(feed) {
		t.Fatal("unchanged version must not churn")
	}
	loaded = reg.loadedIndustries()
	if len(loaded) != 1 || loaded[0] != "ship" {
		t.Fatalf("after v1: industries = %v (the feed page replaces the seed set)", loaded)
	}
	if _, ok := reg.entitiesFor("ship", "probe"); !ok {
		t.Fatal("ship/probe must resolve from the feed block")
	}

	// v2 puts ship into removal: it drops out within one poll (AC-6).
	feedB := page(t, 2, row("ship", "removing"), row("city", "active"))
	if !reg.syncFromFeed(feedB) {
		t.Fatal("v2 sync must report a change")
	}
	loaded = reg.loadedIndustries()
	if len(loaded) != 1 || loaded[0] != "city" {
		t.Fatalf("after removal: industries = %v", loaded)
	}
	if _, ok := reg.entitiesFor("ship", "probe"); ok {
		t.Fatal("a removing industry must stop being tracked")
	}
}

func TestRegistryKeepsLastGoodOnBadIndustryBlock(t *testing.T) {
	reg := newIndustryRegistry()
	feed := page(t, 1, row("ship", "active"))
	reg.syncFromFeed(feed)
	if _, ok := reg.entitiesFor("ship", "probe"); !ok {
		t.Fatal("ship/probe missing after v1")
	}

	// v2: ship's config is malformed JSON (a feed row may carry the config as a
	// JSON string) -- the registry keeps ship's v1 definitions (FR-4.6 last-good).
	bad := `{"config_version": 2, "default_industry_id": "city", "industries": [` +
		`{"industry_id": "ship", "is_default": false, "status": "active", "config": "{broken json"}` + `]}`
	snap, err := industryfeed.ParsePage([]byte(bad))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	feed2 := industryfeed.New(industryfeed.FetcherFunc(func(int64) (*industryfeed.Snapshot, error) {
		return snap, nil
	}), 60_000)
	feed2.PollOnce()
	if !reg.syncFromFeed(feed2) {
		t.Fatal("v2 must report a change")
	}
	if _, ok := reg.entitiesFor("ship", "probe"); !ok {
		t.Fatal("a malformed industry block must keep the last-good definitions")
	}
}