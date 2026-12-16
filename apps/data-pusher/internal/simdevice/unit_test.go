package simdevice

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/await"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock/clocktest"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/iothub/iothubtest"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/unitsync"
)

// fakeController answers set_temperature_unit like the device-controller's
// deviceapi/unit.go and records each unit it was told. With broken set it
// answers 500, as a controller that cannot take the unit.
type fakeController struct {
	broken bool

	mu   sync.Mutex
	got  []string
	path []string
	sig  await.Signal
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
	c.sig.Notify()
	if c.broken {
		http.Error(w, "broken", http.StatusInternalServerError)
		return
	}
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

// A twin with no unit, or one that is not fahrenheit or celsius, leaves the
// controller nothing to confirm: simdevice exits 1 at once (the clock never
// moves, so no timeout can fire) and says why, and prints no unit line.
func TestTwin_DeviceURLWithoutAUnitExits1(t *testing.T) {
	for name, desired := range map[string]map[string]any{
		"no unit": {"activeCookId": "c1"},
		"kelvin":  {"activeCookId": "c1", "temperatureUnit": "kelvin"},
	} {
		t.Run(name, func(t *testing.T) {
			b := iothubtest.NewBroker(t)
			b.SetDesiredQuietly(desired)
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
			if !strings.Contains(res.stderr, "the twin names no temperatureUnit that is fahrenheit or celsius") {
				t.Errorf("stderr does not say the twin names no unit: %s", res.stderr)
			}
			if got, _ := ctl.told(); len(got) != 0 {
				t.Errorf("controller was told %v, want nothing", got)
			}
		})
	}
}

// syncBuffer is stdout a test reads while Main writes it.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
	sig await.Signal
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	n, err := b.buf.Write(p)
	b.mu.Unlock()
	b.sig.Notify()
	return n, err
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// A controller that does not confirm the unit: once --timeout has passed on
// simdevice's clock after the twin line, it exits 1, says the controller did
// not confirm it, and prints no unit line. Once the twin line is out and the
// controller has been asked, the test advances the clock by the timeout
// whenever a timer of that length is armed, until Main returns. A twin request
// timer of the same length may take one of those advances; the loop goes on.
func TestTwin_DeviceURLControllerNeverConfirmsExits1(t *testing.T) {
	const timeout = 300 * time.Millisecond
	b := iothubtest.NewBroker(t)
	b.SetDesiredQuietly(map[string]any{"activeCookId": "c1", "temperatureUnit": "celsius"})
	ctl := &fakeController{broken: true}
	srv := httptest.NewServer(ctl)
	defer srv.Close()
	clk := clocktest.New(clockStart)
	var (
		stdout syncBuffer
		mu     sync.Mutex
		done   bool
		res    runResult
		sig    await.Signal
	)
	go func() {
		r := twinMainTo(t, b, clk, &stdout, "--twin", "--count", "0", "--timeout", "300ms", "--device-url", srv.URL)
		mu.Lock()
		done, res = true, r
		mu.Unlock()
		sig.Notify()
	}()
	finished := func() bool {
		mu.Lock()
		defer mu.Unlock()
		return done
	}
	armed := func() bool {
		if !strings.Contains(stdout.String(), `"event":"twin"`) {
			return false
		}
		// The controller has been asked: the POST is real HTTP, so the clock
		// must not end Main (and cancel the forwarder) before it lands.
		if got, _ := ctl.told(); len(got) == 0 {
			return false
		}
		for _, d := range clk.Pending() {
			if d == timeout {
				return true
			}
		}
		return false
	}
	for !finished() {
		await.Until(t, "Main to arm its unit timeout after asking the controller, or return", func() bool { return finished() || armed() },
			func() any { return clk.Pending() }, clk, &sig, &stdout.sig, &ctl.sig)
		if !finished() {
			clk.Advance(timeout)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if res.code != ExitSendFailed {
		t.Fatalf("exit %d, want %d; stderr: %s", res.code, ExitSendFailed, res.stderr)
	}
	want := fmt.Sprintf("the controller at %s did not confirm the temperature unit \"celsius\" within 300ms", srv.URL)
	if !strings.Contains(res.stderr, want) {
		t.Errorf("stderr:\n got %s\nwant it to contain %s", res.stderr, want)
	}
	if out := stdout.String(); strings.Contains(out, `"event":"unit"`) {
		t.Errorf("printed a unit line: %s", out)
	}
	if got, _ := ctl.told(); len(got) == 0 || got[0] != "celsius" {
		t.Errorf("controller was told %v, want celsius first", got)
	}
}

// --device-url without --twin, or not an http(s) URL, is a usage error.
func TestTwin_DeviceURLBadFlags(t *testing.T) {
	b := iothubtest.NewBroker(t)
	for _, args := range [][]string{
		{"--device-url", "http://127.0.0.1:3000"},
		{"--twin", "--device-url", "127.0.0.1:3000"},
		{"--twin", "--device-url", ""},
		{"--twin", "--device-url", "ftp://127.0.0.1:3000"},
		{"--twin", "--device-url", "http:///api"},
	} {
		if res := runTwinMain(t, b, args...); res.code != ExitUsage {
			t.Errorf("%v: exit %d, want %d (stderr %q)", args, res.code, ExitUsage, res.stderr)
		}
	}
}
