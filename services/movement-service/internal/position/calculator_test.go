package position

import (
	"os"
	"testing"
	"time"

	"github.com/meridian/movement-service/internal/config"
)

func createComplexEntity() config.MovableEntity {
	return config.MovableEntity{
		Paths: map[string][]config.Waypoint{
			"taxiing": {
				{X: 0, Y: 0},   // Start
				{X: 100, Y: 0}, // Mid 1
				{X: 100, Y: 100}, // Mid 2
				{X: 200, Y: 100}, // End
			},
			"stationary": {
				{X: 50, Y: 50},
			},
		},
		NextState: map[string]string{
			"taxiing": "stationary",
		},
	}
}

func TestCompute_PathBoundaries(t *testing.T) {
	entity := createComplexEntity()
	now := time.Now()
	enteredAt := now.Add(-10 * time.Second)
	nextAt := now // Exactly at transition time

	wp, ok := Compute(entity, "taxiing", enteredAt, &nextAt, now)
	if !ok || wp.X != 200 || wp.Y != 100 {
		t.Errorf("Expected final waypoint [200,100] at transition time, got [%v, %v]", wp.X, wp.Y)
	}
}

func TestCompute_SinglePointPath_HoldsPosition(t *testing.T) {
	entity := createComplexEntity()
	now := time.Now()
	enteredAt := now.Add(-5 * time.Second)
	nextAt := now.Add(5 * time.Second)

	wp, ok := Compute(entity, "stationary", enteredAt, &nextAt, now)
	if !ok || wp.X != 50 || wp.Y != 50 {
		t.Errorf("Expected stationary point [50,50], got [%v, %v]", wp.X, wp.Y)
	}
}

func TestCompute_InterpolationModes(t *testing.T) {
	now := time.Now()
	enteredAt := now.Add(-2 * time.Second)
	nextAt := now.Add(8 * time.Second) // 20% of the way through the state
	path := map[string][]config.Waypoint{"moving": {{X: 0, Y: 0}, {X: 100, Y: 0}}}

	linear := config.MovableEntity{Paths: path, Interpolation: config.InterpolationLinear}
	if wp, _ := Compute(linear, "moving", enteredAt, &nextAt, now); wp.X < 19.9 || wp.X > 20.1 {
		t.Errorf("linear: expected x≈20 at 20%%, got %v", wp.X)
	}

	eased := config.MovableEntity{Paths: path, Interpolation: config.InterpolationEaseInOut}
	if wp, _ := Compute(eased, "moving", enteredAt, &nextAt, now); wp.X < 7.9 || wp.X > 8.1 {
		t.Errorf("easeInOut: expected x≈8 at 20%% (2·0.2²), got %v", wp.X)
	}
}

func TestLoad_ReadsInterpolation(t *testing.T) {
	dir := t.TempDir()
	file := dir + "/entities.json"
	body := `{
	  "a": {"computed": {"position": {"interpolation": "linear", "waypoints": {"s": [{"x":1,"y":2}]}}}},
	  "b": {"computed": {"position": {"waypoints": {"s": {"x":1,"y":2}}}}}
	}`
	if err := os.WriteFile(file, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	all, err := config.Load(file)
	if err != nil {
		t.Fatal(err)
	}
	if all["a"].Interpolation != config.InterpolationLinear {
		t.Errorf("a: expected linear, got %q", all["a"].Interpolation)
	}
	if all["b"].Interpolation != config.InterpolationEaseInOut {
		t.Errorf("b: expected default easeInOut, got %q", all["b"].Interpolation)
	}
}

func TestCompute_UnknownState_ReturnsFalse(t *testing.T) {
	entity := createComplexEntity()
	_, ok := Compute(entity, "void", time.Now(), nil, time.Now())
	if ok {
		t.Error("Expected ok=false for unknown state")
	}
}
