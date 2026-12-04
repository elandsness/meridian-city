package config

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

const routedConfig = `{
  "trip": {
    "transitions": [
      {"from": "boarding", "to": "outbound"},
      {"from": "outbound", "to": "inbound"},
      {"from": "inbound", "to": "done"}
    ],
    "computed": {"position": {
      "pathField": "route",
      "routes": {
        "red":  {"waypoints": [{"x": 0, "y": 0, "name": "A"}, {"x": 10, "y": 0}, {"x": 20, "y": 5}]},
        "blue": {"waypoints": [{"x": 0, "y": 50}, {"x": 0, "y": 90}]}
      },
      "waypoints": {
        "boarding": "start",
        "outbound": "route",
        "inbound":  "reverse",
        "done":     "end",
        "parked":   {"x": 7, "y": 7}
      }
    }}
  },
  "untracked": {"transitions": []}
}`

func loadFrom(t *testing.T, body string) map[string]MovableEntity {
	t.Helper()
	p := filepath.Join(t.TempDir(), "entity-config.json")
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	m, err := Load(p)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func TestLoad_RoutesResolvePerInstance(t *testing.T) {
	m := loadFrom(t, routedConfig)
	trip, ok := m["trip"]
	if !ok {
		t.Fatal("trip not tracked")
	}
	if _, ok := m["untracked"]; ok {
		t.Error("entity without computed.position should not be tracked")
	}
	if trip.PathField != "route" {
		t.Errorf("pathField = %q", trip.PathField)
	}

	cases := []struct {
		state, route string
		want         []Waypoint
	}{
		{"boarding", "red", []Waypoint{{0, 0}}},
		{"outbound", "red", []Waypoint{{0, 0}, {10, 0}, {20, 5}}},
		{"inbound", "red", []Waypoint{{20, 5}, {10, 0}, {0, 0}}},
		{"done", "red", []Waypoint{{20, 5}}},
		{"outbound", "blue", []Waypoint{{0, 50}, {0, 90}}},
		{"parked", "blue", []Waypoint{{7, 7}}}, // fixed per-state path wins
		{"outbound", "green", nil},             // unknown route -> no position
		{"nowhere", "red", nil},
	}
	for _, c := range cases {
		if got := trip.PathFor(c.state, c.route); !reflect.DeepEqual(got, c.want) {
			t.Errorf("PathFor(%s, %s) = %v, want %v", c.state, c.route, got, c.want)
		}
	}
}

func TestLoad_ReverseDoesNotMutateRoute(t *testing.T) {
	trip := loadFrom(t, routedConfig)["trip"]
	_ = trip.PathFor("inbound", "red")
	if got := trip.PathFor("outbound", "red"); got[0] != (Waypoint{0, 0}) {
		t.Errorf("route mutated by reverse: %v", got)
	}
}

func TestLoad_TokensIgnoredWithoutPathField(t *testing.T) {
	m := loadFrom(t, `{"x": {"computed": {"position": {
	  "routes": {"r": {"waypoints": [{"x": 1, "y": 1}]}},
	  "waypoints": {"moving": "route"}}}}}`)
	if _, ok := m["x"]; ok {
		t.Error("route tokens without pathField should leave the entity untracked")
	}
}
