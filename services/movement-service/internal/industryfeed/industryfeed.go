// GENERATED from libs/industry-context/go/industryfeed/industryfeed.go -- edit there, then run scripts/sync-industry-context.sh
// Package industryfeed is the Go half of the FR-4.3 industry config feed: it
// polls demo-control-api's internal industry feed (GET /internal/industries?
// since_version=) and swaps an immutable Snapshot only when the version
// changed, so consumers read per-industry config from the snapshot and never
// from the store's tables. A failed poll keeps the last good snapshot (FR-4.6).
//
// Wire contract (snake_case, identical for every language client):
//
//	{"config_version": N, "default_industry_id": "...",
//	 "industries": [{"industry_id": "...", "is_default": bool,
//	                  "status": "...", "config": {...}}]}
package industryfeed

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Entry is one feed row: an industry's raw config plus its store status.
type Entry struct {
	IndustryID string          `json:"industry_id"`
	IsDefault  bool            `json:"is_default"`
	Status     string          `json:"status"`
	Config     json.RawMessage `json:"config"`
}

// Snapshot is the immutable point-in-time view (FR-4.4): one per poll.
type Snapshot struct {
	version           int64
	defaultIndustryID string
	byID              map[string]Entry
}

// Version is the store's config_version the snapshot was taken at.
func (s *Snapshot) Version() int64 { return s.version }

// DefaultIndustryID is the install's default industry ("" when unset).
func (s *Snapshot) DefaultIndustryID() string { return s.defaultIndustryID }

// Industries is the industry_id -> Entry map (never nil; read-only by contract).
func (s *Snapshot) Industries() map[string]Entry { return s.byID }

// Entry looks one industry up.
func (s *Snapshot) Entry(id string) (Entry, bool) {
	e, ok := s.byID[id]
	return e, ok
}

// ConfigFor returns the industry's raw config JSON, or nil when not loaded.
func (s *Snapshot) ConfigFor(id string) []byte {
	e, ok := s.byID[id]
	if !ok {
		return nil
	}
	return e.Config
}

// FetcherFunc adapts a plain function to the Fetcher interface.
type FetcherFunc func(sinceVersion int64) (*Snapshot, error)

// Fetch implements Fetcher.
func (f FetcherFunc) Fetch(sinceVersion int64) (*Snapshot, error) { return f(sinceVersion) }

// Fetcher is the transport seam: returns (nil, nil) for "unchanged" (304),
// or the fresh snapshot. A non-nil error keeps the last good snapshot.
type Fetcher interface {
	Fetch(sinceVersion int64) (*Snapshot, error)
}

// Feed polls a Fetcher on a background goroutine.
type Feed struct {
	fetcher    Fetcher
	pollMillis int64

	mu       sync.RWMutex
	snapshot *Snapshot

	stopOnce sync.Once
	stop     chan struct{}
}

// New builds a Feed. pollMillis <= 0 means the 10 s contract default (FR-4.3).
func New(fetcher Fetcher, pollMillis int64) *Feed {
	if pollMillis <= 0 {
		pollMillis = 10_000
	}
	return &Feed{
		fetcher:    fetcher,
		pollMillis: pollMillis,
		snapshot:   &Snapshot{byID: map[string]Entry{}},
		stop:       make(chan struct{}),
	}
}

// Start begins polling on a daemon goroutine. Idempotent.
func (f *Feed) Start() {
	go func() {
		ticker := time.NewTicker(time.Duration(f.pollMillis) * time.Millisecond)
		defer ticker.Stop()
		f.pollOnce() // first poll immediately, like the Java client's 0 initial delay
		for {
			select {
			case <-ticker.C:
				f.pollOnce()
			case <-f.stop:
				return
			}
		}
	}()
}

// Close stops the poller. Safe to call more than once / never at all.
func (f *Feed) Close() {
	f.stopOnce.Do(func() { close(f.stop) })
}

// Snapshot returns the current snapshot (never nil).
func (f *Feed) Snapshot() *Snapshot {
	f.mu.RLock()
	defer f.mu.RUnlock()
	return f.snapshot
}

// PollOnce runs one poll cycle. Never fails visibly: failures keep the last
// good snapshot (FR-4.6) -- exported for tests.
func (f *Feed) PollOnce() {
	f.pollOnce()
}

func (f *Feed) pollOnce() {
	fresh, err := f.fetcher.Fetch(f.Snapshot().Version())
	if err != nil {
		return // keep the last good snapshot; retry next tick
	}
	if fresh == nil {
		return // unchanged (304)
	}
	f.mu.Lock()
	if fresh.version != f.snapshot.version {
		f.snapshot = fresh
	}
	f.mu.Unlock()
}

// HTTPFetcher returns the real transport: GET baseURL?since_version=N. A 304
// means unchanged; a 200 body is parsed into a Snapshot; anything else errors.
func HTTPFetcher(baseURL string) Fetcher {
	client := &http.Client{Timeout: 10 * time.Second}
	return FetcherFunc(func(sinceVersion int64) (*Snapshot, error) {
		sep := "?"
		if strings.Contains(baseURL, "?") {
			sep = "&"
		}
		url := fmt.Sprintf("%s%ssince_version=%d", baseURL, sep, sinceVersion)
		req, err := http.NewRequest(http.MethodGet, url, nil)
		if err != nil {
			return nil, err
		}
		res, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		defer res.Body.Close()
		if res.StatusCode == http.StatusNotModified {
			return nil, nil
		}
		if res.StatusCode != http.StatusOK {
			return nil, fmt.Errorf("industry feed HTTP %d", res.StatusCode)
		}
		body, err := io.ReadAll(res.Body)
		if err != nil {
			return nil, err
		}
		return ParsePage(body)
	})
}

// ParsePage parses the feed contract JSON into a Snapshot.
func ParsePage(body []byte) (*Snapshot, error) {
	var page struct {
		ConfigVersion     int64            `json:"config_version"`
		DefaultIndustryID *string          `json:"default_industry_id"`
		Industries        []map[string]any `json:"industries"`
	}
	if err := json.Unmarshal(body, &page); err != nil {
		return nil, err
	}
	byID := make(map[string]Entry, len(page.Industries))
	for _, row := range page.Industries {
		id, _ := row["industry_id"].(string)
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		e := Entry{IndustryID: id, Status: ""}
		if v, ok := row["is_default"].(bool); ok {
			e.IsDefault = v
		}
		if v, ok := row["status"].(string); ok {
			e.Status = v
		}
		if cfg, ok := row["config"]; ok {
			var raw []byte
			if s, isStr := cfg.(string); isStr {
				raw = []byte(s) // a feed row may carry the config as a JSON string
			} else {
				var merr error
				raw, merr = json.Marshal(cfg)
				if merr != nil {
					return nil, merr
				}
			}
			e.Config = raw
		}
		byID[id] = e
	}
	def := ""
	if page.DefaultIndustryID != nil {
		def = *page.DefaultIndustryID
	}
	return &Snapshot{version: page.ConfigVersion, defaultIndustryID: def, byID: byID}, nil
}