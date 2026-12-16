// GENERATED from libs/industry-context/go/industryctx/industryctx_test.go -- edit there, then run scripts/sync-industry-context.sh
package industryctx

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestWithIndustryRoundTrip(t *testing.T) {
	ctx := context.Background()
	if id, ok := FromContext(ctx); ok || id != "" {
		t.Fatalf("empty context must be untagged, got %q", id)
	}
	ctx = WithIndustry(ctx, "  shipping  ")
	if id := Current(ctx); id != "shipping" {
		t.Fatalf("want shipping, got %q", id)
	}
	// Empty ids never tag.
	if id := Current(WithIndustry(ctx, "   ")); id != "shipping" {
		t.Fatalf("empty id must not clobber the context, got %q", id)
	}
}

func TestInjectTransportAddsHeader(t *testing.T) {
	var got http.Header
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.Header.Clone()
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	client := &http.Client{Transport: InjectTransport(http.DefaultTransport)}
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, srv.URL, nil)
	if _, err := client.Do(req); err != nil {
		t.Fatalf("untagged request failed: %v", err)
	}
	if got.Get(Header) != "" {
		t.Fatalf("untagged request must not carry the header, got %q", got.Get(Header))
	}

	ctx := WithIndustry(context.Background(), "airport")
	req, _ = http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
	if _, err := client.Do(req); err != nil {
		t.Fatalf("tagged request failed: %v", err)
	}
	if got.Get(Header) != "airport" {
		t.Fatalf("want airport, got %q", got.Get(Header))
	}
}

func TestMiddlewareReadsHeader(t *testing.T) {
	handler := Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if id := Current(r.Context()); id != "banking" {
			t.Errorf("want banking, got %q", id)
		}
		w.WriteHeader(http.StatusOK)
	}))
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set(Header, " banking ")
	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("want 200, got %d", rr.Code)
	}
}