package config

import (
	"encoding/json"
	"os"
)

type transition struct {
	From      string                 `json:"from"`
	To        string                 `json:"to"`
	Exception string                 `json:"exception"`
	When      map[string]interface{} `json:"when"`
}

func isStochastic(t transition) bool {
	if t.Exception != "" {
		return true
	}
	if t.When == nil {
		return false
	}
	_, hasProbability := t.When["probability"]
	return hasProbability
}

type Waypoint struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

type route struct {
	Waypoints []Waypoint `json:"waypoints"`
}

type position struct {
	// Per state: a single Waypoint, a slice of Waypoints, or -- with `routes` --
	// one of the route tokens below.
	Waypoints map[string]interface{} `json:"waypoints"`
	// Optional named routes, chosen per instance by the value of the entity
	// field named in PathField (e.g. a transit trip's `route`). Lets one entity
	// type move along many different geometries from config alone.
	PathField string           `json:"pathField"`
	Routes    map[string]route `json:"routes"`
	// "linear" | "easeInOut" (default when absent or unrecognised).
	Interpolation string `json:"interpolation"`
}

// Route tokens usable as a state's waypoints when the entity declares routes.
const (
	RouteFull    = "route"   // the whole route, first stop to last
	RouteReverse = "reverse" // the whole route, last stop to first
	RouteStart   = "start"   // parked at the route's first stop
	RouteEnd     = "end"     // parked at the route's last stop
)

const (
	InterpolationLinear    = "linear"
	InterpolationEaseInOut = "easeInOut"
)

type computed struct {
	Position *position `json:"position"`
}

type entityDefinition struct {
	Transitions []transition `json:"transitions"`
	Computed    *computed    `json:"computed"`
}

type MovableEntity struct {
	// Paths are fixed per-state geometries.
	Paths map[string][]Waypoint
	// RouteStates maps a state to a route token, resolved per instance against
	// Routes[<value of PathField>]; see PathFor.
	RouteStates map[string]string
	Routes      map[string][]Waypoint
	PathField   string
	NextState   map[string]string
	// Interpolation is computed.position.interpolation; see the Interpolation* constants.
	Interpolation string
}

func Load(path string) (map[string]MovableEntity, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var all map[string]entityDefinition
	if err := json.Unmarshal(raw, &all); err != nil {
		return nil, err
	}
	return buildMovable(all), nil
}

// FromIndustryBlock derives the per-type movable map from an industry config
// block -- a demo-config feed row's config ({"entities": {...}}), carrying the
// same entity definitions as the mounted entity-config.json (FR-4.3/FR-4.7).
func FromIndustryBlock(raw []byte) (map[string]MovableEntity, error) {
	if len(raw) == 0 {
		return map[string]MovableEntity{}, nil
	}
	var block struct {
		Entities map[string]entityDefinition `json:"entities"`
	}
	if err := json.Unmarshal(raw, &block); err != nil {
		return nil, err
	}
	return buildMovable(block.Entities), nil
}

func buildMovable(all map[string]entityDefinition) map[string]MovableEntity {
	result := make(map[string]MovableEntity)
	for entityType, def := range all {
		if def.Computed == nil || def.Computed.Position == nil || def.Computed.Position.Waypoints == nil {
			continue
		}

		paths := make(map[string][]Waypoint)
		routeStates := make(map[string]string)
		for state, val := range def.Computed.Position.Waypoints {
			// Case 0: a route token ("route", "reverse", "start", "end")
			if tok, ok := val.(string); ok {
				switch tok {
				case RouteFull, RouteReverse, RouteStart, RouteEnd:
					routeStates[state] = tok
				}
				continue
			}
			// Case 1: It's already a slice ([]interface{})
			if slice, ok := val.([]interface{}); ok {
				pts := make([]Waypoint, 0, len(slice))
				for _, item := range slice {
					if m, ok := item.(map[string]interface{}); ok {
						pts = append(pts, Waypoint{
							X: castFloat(m["x"]),
							Y: castFloat(m["y"]),
						})
					}
				}
				paths[state] = pts
			} else if m, ok := val.(map[string]interface{}); ok {
				// Case 2: It's a single point map - wrap it in a slice for the engine
				paths[state] = []Waypoint{{
					X: castFloat(m["x"]),
					Y: castFloat(m["y"]),
				}}
			}
		}

		routes := make(map[string][]Waypoint)
		for key, r := range def.Computed.Position.Routes {
			if len(r.Waypoints) > 0 {
				routes[key] = r.Waypoints
			}
		}
		if len(routes) == 0 || def.Computed.Position.PathField == "" {
			routeStates = map[string]string{} // tokens need both routes and a pathField
		}

		if len(paths) == 0 && len(routeStates) == 0 {
			continue
		}

		firstAny := make(map[string]string)
		nextState := make(map[string]string)
		for _, t := range def.Transitions {
			if _, exists := firstAny[t.From]; !exists {
				firstAny[t.From] = t.To
			}
			if _, exists := nextState[t.From]; !exists && !isStochastic(t) {
				nextState[t.From] = t.To
			}
		}
		for from, to := range firstAny {
			if _, exists := nextState[from]; !exists {
				nextState[from] = to
			}
		}
		interpolation := def.Computed.Position.Interpolation
		if interpolation != InterpolationLinear {
			interpolation = InterpolationEaseInOut
		}
		result[entityType] = MovableEntity{
			Paths:         paths,
			RouteStates:   routeStates,
			Routes:        routes,
			PathField:     def.Computed.Position.PathField,
			NextState:     nextState,
			Interpolation: interpolation,
		}
	}
	return result
}

// PathFor returns the geometry for an instance in `state`. A fixed per-state
// path wins; otherwise a route token resolves against the route named by the
// instance's PathField value (routeKey). nil = no position in this state.
func (e MovableEntity) PathFor(state, routeKey string) []Waypoint {
	if p, ok := e.Paths[state]; ok && len(p) > 0 {
		return p
	}
	tok, ok := e.RouteStates[state]
	if !ok {
		return nil
	}
	r := e.Routes[routeKey]
	if len(r) == 0 {
		return nil
	}
	switch tok {
	case RouteFull:
		return r
	case RouteReverse:
		rev := make([]Waypoint, len(r))
		for i, p := range r {
			rev[len(r)-1-i] = p
		}
		return rev
	case RouteStart:
		return r[:1]
	case RouteEnd:
		return r[len(r)-1:]
	}
	return nil
}

func castFloat(i interface{}) float64 {
	if f, ok := i.(float64); ok {
		return f
	}
	return 0.0
}
