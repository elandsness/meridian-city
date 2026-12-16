package config

import (
	"testing"
)

// FR-4.3/FR-4.7: movement-service derives its movable-entity geometry from a
// feed row's industry block ({\"entities\": {...}}), the same derivation as the
// mounted entity-config.json.

const feedBlock = `{
  "id": "ship",
  "entities": {
    "vessel": {
      "transitions": [{"from": "queued", "to": "sailing"}],
      "computed": {
        "position": {
          "waypoints": {
            "queued": [{"x": 0, "y": 0}, {"x": 1, "y": 1}],
            "sailing": "route"
          },
          "routes": {"north": {"waypoints": [{"x": 5, "y": 5}]}},
          "pathField": "route_name",
          "interpolation": "linear"
        }
      }
    },
    "ignored_no_position": {"transitions": []}
  }
}`

func TestFromIndustryBlockDerivesMovableEntities(t *testing.T) {
	got, err := FromIndustryBlock([]byte(feedBlock))
	if err != nil {
		t.Fatalf("FromIndustryBlock: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("expected 1 movable type (position-less types are skipped), got %d", len(got))
	}
	vessel, ok := got["vessel"]
	if !ok {
		t.Fatal("vessel missing")
	}
	if len(vessel.Paths["queued"]) != 2 {
		t.Fatalf("queued waypoints = %v", vessel.Paths["queued"])
	}
	if vessel.RouteStates["sailing"] != RouteFull {
		t.Fatalf("route token not resolved: %v", vessel.RouteStates)
	}
	if vessel.PathField != "route_name" || vessel.Interpolation != InterpolationLinear {
		t.Fatalf("pathField/interpolation = %q/%q", vessel.PathField, vessel.Interpolation)
	}
	if len(vessel.NextState["queued"]) == 0 || vessel.NextState["queued"] != "sailing" {
		t.Fatalf("nextState = %v", vessel.NextState)
	}
}

func TestFromIndustryBlockEmptyAndMalformed(t *testing.T) {
	empty, err := FromIndustryBlock(nil)
	if err != nil || len(empty) != 0 {
		t.Fatalf("nil block: map=%v err=%v", empty, err)
	}
	if _, err := FromIndustryBlock([]byte("{not json")); err == nil {
		t.Fatal("malformed block must error (caller keeps last-good)")
	}
}