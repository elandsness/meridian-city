// GENERATED from libs/industry-context/go/industryfeed/industryfeed_test.go -- edit there, then run scripts/sync-industry-context.sh
package industryfeed

import (
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

// FR-4.3/4.4/4.6: the Go feed client swaps snapshots on version change and
// never loses the last good one. Mirrors the Java IndustryConfigFeedTest.

const page = `{"config_version": 7, "default_industry_id": "city",
 "industries": [
   {"industry_id": "city", "is_default": true, "status": "active", "config": {"a": 1}},
   {"industry_id": "airport", "is_default": false, "status": "active", "config": {"a": 2}},
   {"industry_id": "blank", "is_default": false, "status": "active"}
 ]}`

func TestParsePageReadsTheFeedContract(t *testing.T) {
	snap, err := ParsePage([]byte(page))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if snap.Version() != 7 {
		t.Fatalf("version = %d, want 7", snap.Version())
	}
	if snap.DefaultIndustryID() != "city" {
		t.Fatalf("default = %q", snap.DefaultIndustryID())
	}
	if len(snap.Industries()) != 3 {
		t.Fatalf("industries = %d, want 3", len(snap.Industries()))
	}
	e, ok := snap.Entry("city")
	if !ok || !e.IsDefault || e.Status != "active" {
		t.Fatalf("city entry = %+v", e)
	}
	if snap.ConfigFor("airport") == nil {
		t.Fatal("airport config missing")
	}
	if snap.ConfigFor("nope") != nil {
		t.Fatal("unknown industry must have no config")
	}
	if _, ok := snap.Entry("blank"); !ok {
		t.Fatal("row without a config key must still be listed")
	}
}

func TestPollSwapsOnlyOnVersionChangeAndSurvivesFailures(t *testing.T) {
	var calls, served int
	var mu sync.Mutex
	fetcher := FetcherFunc(func(sinceVersion int64) (*Snapshot, error) {
		mu.Lock()
		defer mu.Unlock()
		calls++
		if calls <= 2 {
			return nil, errFeedDown
		}
		served++
		if served == 1 {
			return ParsePage([]byte(page))
		}
		return nil, nil // unchanged
	})
	f := New(fetcher, 1)
	f.PollOnce()
	f.PollOnce()
	if f.Snapshot().Version() != 0 {
		t.Fatal("failed polls must keep the last good snapshot")
	}
	f.PollOnce()
	if f.Snapshot().Version() != 7 {
		t.Fatal("a changed version must swap the snapshot")
	}
	if _, ok := f.Snapshot().Entry("airport"); !ok {
		t.Fatal("airport entry missing after swap")
	}
	f.PollOnce()
	if f.Snapshot().Version() != 7 {
		t.Fatal("unchanged polls must not churn")
	}
	f.Close()
}

func TestHTTPFetcherAgainstRealServer(t *testing.T) {
	var hits int
	var mu sync.Mutex
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		hits++
		n := hits
		mu.Unlock()
		if r.URL.Query().Get("since_version") != "0" {
			t.Errorf("since_version = %q", r.URL.Query().Get("since_version"))
		}
		if n == 1 {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(page))
	}))
	defer srv.Close()

	fetcher := HTTPFetcher(srv.URL)
	snap, err := fetcher.Fetch(0)
	if err != nil || snap != nil {
		t.Fatalf("304 must mean unchanged: snap=%v err=%v", snap, err)
	}
	snap, err = fetcher.Fetch(0)
	if err != nil {
		t.Fatalf("200 fetch: %v", err)
	}
	if snap == nil || snap.Version() != 7 {
		t.Fatalf("expected version 7, got %+v", snap)
	}

	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer bad.Close()
	if _, err := HTTPFetcher(bad.URL).Fetch(0); err == nil {
		t.Fatal("500 must surface as an error (which keeps the last good snapshot)")
	}
}

var errFeedDown = feedDownError{}

type feedDownError struct{}

func (feedDownError) Error() string { return "feed down" }