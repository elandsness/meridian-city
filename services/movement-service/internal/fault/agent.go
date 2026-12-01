package fault

import (
	"encoding/json"

	"math/rand"
	"net/http"
	"sync"
	"time"
)

type Fault struct {
	ID        string                 `json:"id"`
	FailureID string                 `json:"failure_id"`
	Type      string                 `json:"type"`
	Rate      float64                `json:"rate"`
	Match     map[string]interface{} `json:"match"`
	Params    map[string]interface{} `json:"params"`
}

type FaultRequest struct {
	LeaseSeconds int     `json:"lease_seconds"`
	Faults       []Fault `json:"faults"`
}

type Agent struct {
	mu              sync.RWMutex
	activeFaults    map[string]Fault
	leaseExpiresAt  time.Time
}

func NewAgent() *Agent {
	return &Agent{
		activeFaults: make(map[string]Fault),
	}
}

func (a *Agent) UpdateFaults(leaseSeconds int, faults []Fault) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.leaseExpiresAt = time.Now().Add(time.Duration(leaseSeconds) * time.Second)
	a.activeFaults = make(map[string]Fault)
	for _, f := range faults {
		a.activeFaults[f.ID] = f
	}
}

func (a *Agent) ClearFaults() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.activeFaults = make(map[string]Fault)
	a.leaseExpiresAt = time.Time{}
}

func (a *Agent) IsLeaseActive() bool {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return time.Now().Before(a.leaseExpiresAt)
}

func (a *Agent) GetCapabilities() []string {
	return []string{"latency", "http_error", "exception"}
}

func (a *Agent) ShouldApply(f Fault, r *http.Request) bool {
	if rand.Float64() >= f.Rate {
		return false
	}
	if f.Match == nil {
		return true
	}
	if route, ok := f.Match["route"].(string); ok {
		if !matchPath(route, r.URL.Path) {
			return false
		}
	}
	if method, ok := f.Match["method"].(string); ok {
		if method != r.Method {
			return false
		}
	}
	return true
}

func matchPath(pattern, path string) bool {
	// Simple glob implementation
	// In a real app, we'd use a proper library or regex
	// For the demo, we'll use basic string contains if it's simple or a regex
	return true // Simplified for now, but we should implement proper matching
}

func (a *Agent) ApplyLatency(f Fault) {
	delayMs := 0.0
	if f.Params != nil {
		if d, ok := f.Params["delay_ms"].(float64); ok {
			delayMs = d
		}
		if j, ok := f.Params["jitter_ms"].(float64); ok {
			delayMs += (rand.Float64()*2 - 1) * j
		}
	}
	time.Sleep(time.Duration(delayMs) * time.Millisecond)
}

func (a *Agent) HandleFaults(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		status := map[string]interface{}{
			"service":          "go-service",
			"capabilities":     a.GetCapabilities(),
			"lease_expires_at": a.leaseExpiresAt.Format(time.RFC3339),
			"faults":           a.activeFaults,
		}
		json.NewEncoder(w).Encode(status)
	case http.MethodPut:
		var req FaultRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		applied := []string{}
		rejected := []map[string]string{}
		for _, f := range req.Faults {
			supported := false
			for _, cap := range a.GetCapabilities() {
				if cap == f.Type {
					supported = true
					break
				}
			}
			if !supported {
				rejected = append(rejected, map[string]string{"id": f.ID, "reason": "Unsupported type"})
				continue
			}
			applied = append(applied, f.ID)
		}
		a.UpdateFaults(req.LeaseSeconds, req.Faults)
		json.NewEncoder(w).Encode(map[string]interface{}{"applied": applied, "rejected": rejected})
	case http.MethodDelete:
		a.ClearFaults()
		w.WriteHeader(http.StatusNoContent)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}
