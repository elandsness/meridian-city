// GENERATED from libs/industry-context/go/industryctx/industryctx.go -- edit there, then run scripts/sync-industry-context.sh
// Package industryctx propagates the Meridian industry request context
// (Phase 2, FR-3). The industry travels as the X-Meridian-Industry header:
// Middleware reads it from inbound requests into the request context, and
// InjectTransport re-adds it to outbound requests (FR-3.3). Generator loops
// run with WithIndustry(ctx, id) so everything they produce is tagged.
//
package industryctx

import (
	"context"
	"net/http"
	"strings"
)

// Header is the wire name of the industry header.
const Header = "X-Meridian-Industry"

type industryKeyType struct{}

var industryKey industryKeyType

// WithIndustry returns ctx carrying the industry. Empty ids are ignored —
// the context simply stays untagged (the degenerate no-default state).
func WithIndustry(ctx context.Context, industry string) context.Context {
	id := strings.TrimSpace(industry)
	if id == "" {
		return ctx
	}
	return context.WithValue(ctx, industryKey, id)
}

// FromContext returns the industry in ctx, if any.
func FromContext(ctx context.Context) (string, bool) {
	if ctx == nil {
		return "", false
	}
	id, ok := ctx.Value(industryKey).(string)
	return id, ok && id != ""
}

// Current returns the industry in ctx, or "" when untagged.
func Current(ctx context.Context) string {
	id, _ := FromContext(ctx)
	return id
}

type roundTripperFunc func(*http.Request) (*http.Response, error)

func (f roundTripperFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

// InjectTransport wraps base so every outbound request carries the industry
// from the request's context. The caller must create requests with the tagged
// context (http.NewRequestWithContext).
func InjectTransport(base http.RoundTripper) http.RoundTripper {
	if base == nil {
		base = http.DefaultTransport
	}
	return roundTripperFunc(func(req *http.Request) (*http.Response, error) {
		if id := Current(req.Context()); id != "" && req.Header.Get(Header) == "" {
			clone := req.Clone(req.Context())
			clone.Header.Set(Header, id)
			req = clone
		}
		return base.RoundTrip(req)
	})
}

// Middleware reads the industry header from inbound requests into the
// request context. Services without an inbound HTTP surface (movement-service)
// don't use it; they tag their loop contexts with WithIndustry instead.
func Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if id := strings.TrimSpace(r.Header.Get(Header)); id != "" {
			r = r.WithContext(WithIndustry(r.Context(), id))
		}
		next.ServeHTTP(w, r)
	})
}