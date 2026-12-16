package iothub

import (
	"slices"
	"sync"
	"testing"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/await"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/iothub/iothubtest"
)

// unitRecorder is a UnitSink that records each unit. It is an await.Source.
type unitRecorder struct {
	await.Signal
	mu    sync.Mutex
	units []string
}

func (u *unitRecorder) Desired(unit string) {
	u.mu.Lock()
	u.units = append(u.units, unit)
	u.mu.Unlock()
	u.Notify()
}

func (u *unitRecorder) got() []string {
	u.mu.Lock()
	defer u.mu.Unlock()
	return append([]string(nil), u.units...)
}

// #1009: the twin read on connect hands the desired temperatureUnit to the
// UnitSink, before the first sync counts as done.
func TestTwin_ConnectPassesTheDesiredUnit(t *testing.T) {
	b := iothubtest.NewBroker(t)
	b.SetDesiredQuietly(map[string]any{"temperatureUnit": "celsius"})
	units := &unitRecorder{}
	startTwinClient(t, b, &memState{}, WithUnitTwin(units))

	if got := units.got(); !slices.Equal(got, []string{"celsius"}) {
		t.Fatalf("units = %v, want [celsius]", got)
	}
}

// A twin the API has not written a unit to tells the sink nothing, so the
// controller keeps its last known unit.
func TestTwin_NoDesiredUnitTellsNothing(t *testing.T) {
	b := iothubtest.NewBroker(t)
	b.SetDesiredQuietly(map[string]any{"activeCookId": "c1", "temperatureUnit": nil})
	units := &unitRecorder{}
	startTwinClient(t, b, &memState{}, WithUnitTwin(units))

	// A wrong type is dropped too.
	v := b.SetDesired(map[string]any{"temperatureUnit": 7})
	awaitReport(t, b, "the report of the patch with a number", "c1", nil, v)
	// A patch without the unit tells nothing either.
	v = b.SetDesired(map[string]any{"correlationId": "r1"})
	awaitReport(t, b, "the report of the cook patch", "c1", "r1", v)
	if got := units.got(); len(got) != 0 {
		t.Fatalf("units = %v, want none", got)
	}
}

// A desired patch carrying only the unit (the API's PATCH /devices/{id}) is
// passed on, and the twin still applies and reports its version, keeping the
// cook.
func TestTwin_UnitPatchIsPassedOnAndReported(t *testing.T) {
	b := iothubtest.NewBroker(t)
	b.SetDesiredQuietly(map[string]any{"activeCookId": "c1", "correlationId": "r1"})
	units := &unitRecorder{}
	startTwinClient(t, b, &memState{}, WithUnitTwin(units))

	v := b.SetDesired(map[string]any{"temperatureUnit": "celsius"})
	awaitReport(t, b, "the report of the unit patch", "c1", "r1", v)
	v = b.SetDesired(map[string]any{"temperatureUnit": "fahrenheit"})
	awaitReport(t, b, "the report of the second unit patch", "c1", "r1", v)
	await.Until(t, "both units", func() bool { return slices.Equal(units.got(), []string{"celsius", "fahrenheit"}) },
		func() any { return units.got() }, units)
}

// The unit set while the device was offline reaches the sink on reconnect.
func TestTwin_UnitSetWhileOfflineIsPassedOnReconnect(t *testing.T) {
	b := iothubtest.NewBroker(t)
	units := &unitRecorder{}
	_, clk := startTwinClient(t, b, &memState{}, WithUnitTwin(units))

	b.DropConnections()
	b.SetDesiredQuietly(map[string]any{"temperatureUnit": "celsius"})
	advanceWhenPending(t, clk, testBackoff, "the reconnect backoff after the drop")
	await.Until(t, "celsius after the reconnect", func() bool { return slices.Equal(units.got(), []string{"celsius"}) },
		func() any { return units.got() }, units)
}
