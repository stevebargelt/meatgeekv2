package simdevice

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/iothub/iothubtest"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/unitsync"
)

// fakeController answers set_temperature_unit like the device-controller's
// deviceapi/unit.go and records each unit it was told.
type fakeController struct {
	mu   sync.Mutex
	got  []string
	path []string
}

func (c *fakeController) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	var req struct {
		TemperatureUnit string `json:"temperatureUnit"`
	}
	_ = json.Unmarshal(body, &req)
	c.mu.Lock()
	c.got = append(c.got, req.TemperatureUnit)
	c.path = append(c.path, r.Method+" "+r.URL.Path)
	c.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	// gobot's envelope: result is a JSON string.
	result, _ := json.Marshal(map[string]string{"temperatureUnit": req.TemperatureUnit})
	_ = json.NewEncoder(w).Encode(map[string]string{"result": string(result)})
}

func (c *fakeController) told() ([]string, []string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.got...), append([]string(nil), c.path...)
}

// --device-url tells the controller there the twin's temperature unit,
// through the pusher's own forwarder, and prints the unit line once the
// controller confirms it: after the twin line, before the readings.
func TestTwin_DeviceURLTellsTheControllerTheTwinsUnit(t *testing.T) {
	b := iothubtest.NewBroker(t)
	b.SetDesiredQuietly(map[string]any{"activeCookId": "c1", "temperatureUnit": "celsius"})
	ctl := &fakeController{}
	srv := httptest.NewServer(ctl)
	defer srv.Close()

	res := runTwinMain(t, b, "--twin", "--count", "1", "--timeout", "5s", "--device-url", srv.URL)
	if res.code != ExitOK {
		t.Fatalf("exit %d, stderr: %s", res.code, res.stderr)
	}
	lines := stdoutLines(res.stdout)
	if len(lines) != 3 {
		t.Fatalf("want 3 stdout lines (twin, unit, reading), got %d:\n%s", len(lines), res.stdout)
	}
	if !strings.HasPrefix(lines[0], `{"event":"twin"`) {
		t.Errorf("first line is not the twin line: %s", lines[0])
	}
	if want := `{"event":"unit","temperatureUnit":"celsius"}`; lines[1] != want {
		t.Errorf("unit line:\n got %s\nwant %s", lines[1], want)
	}
	if !strings.Contains(lines[2], `"messageId"`) {
		t.Errorf("third line is not a reading: %s", lines[2])
	}
	got, paths := ctl.told()
	if len(got) == 0 || got[0] != "celsius" {
		t.Errorf("controller was told %v, want celsius first", got)
	}
	if len(paths) == 0 || paths[0] != "POST "+unitsync.CommandPath {
		t.Errorf("controller got %v, want POST %s", paths, unitsync.CommandPath)
	}
}

// A twin with no unit leaves the controller nothing to confirm: simdevice
// exits 1 at once and says why, and prints no unit line.
func TestTwin_DeviceURLWithoutAUnitExits1(t *testing.T) {
	b := iothubtest.NewBroker(t)
	b.SetDesiredQuietly(map[string]any{"activeCookId": "c1"})
	ctl := &fakeController{}
	srv := httptest.NewServer(ctl)
	defer srv.Close()
	res := runTwinMain(t, b, "--twin", "--count", "0", "--timeout", "5s", "--device-url", srv.URL)
	if res.code != ExitSendFailed {
		t.Fatalf("exit %d, want %d; stderr: %s", res.code, ExitSendFailed, res.stderr)
	}
	if strings.Contains(res.stdout, `"event":"unit"`) {
		t.Errorf("printed a unit line: %s", res.stdout)
	}
	if !strings.Contains(res.stderr, "temperature unit") {
		t.Errorf("stderr does not say the unit was not confirmed: %s", res.stderr)
	}
	if got, _ := ctl.told(); len(got) != 0 {
		t.Errorf("controller was told %v, want nothing", got)
	}
}

// --device-url without --twin, or not an http(s) URL, is a usage error.
func TestTwin_DeviceURLBadFlags(t *testing.T) {
	b := iothubtest.NewBroker(t)
	for _, args := range [][]string{
		{"--device-url", "http://127.0.0.1:3000"},
		{"--twin", "--device-url", "127.0.0.1:3000"},
		{"--twin", "--device-url", ""},
	} {
		if res := runTwinMain(t, b, args...); res.code != ExitUsage {
			t.Errorf("%v: exit %d, want %d (stderr %q)", args, res.code, ExitUsage, res.stderr)
		}
	}
}
