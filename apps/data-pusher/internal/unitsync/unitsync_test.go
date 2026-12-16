package unitsync

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sirupsen/logrus"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/await"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock/clocktest"
)

// fakeController is the controller's set_temperature_unit command. answer
// decides each reply (status, body); by default it answers like the
// controller does. It is an await.Source: it signals after each request.
type fakeController struct {
	await.Signal
	mu     sync.Mutex
	posts  []post
	answer func(unit string) (int, string)
}

type post struct {
	method, path, contentType, unit string
}

func controllerResult(result map[string]any) string {
	inner, _ := json.Marshal(result)
	outer, _ := json.Marshal(map[string]string{"result": string(inner)})
	return string(outer)
}

func newFakeController(t *testing.T) (*fakeController, string) {
	c := &fakeController{answer: func(unit string) (int, string) {
		return http.StatusOK, controllerResult(map[string]any{"temperatureUnit": unit})
	}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body struct {
			TemperatureUnit string `json:"temperatureUnit"`
		}
		_ = json.Unmarshal(raw, &body)
		c.mu.Lock()
		c.posts = append(c.posts, post{r.Method, r.URL.Path, r.Header.Get("Content-Type"), body.TemperatureUnit})
		answer := c.answer
		c.mu.Unlock()
		status, out := answer(body.TemperatureUnit)
		w.WriteHeader(status)
		_, _ = io.WriteString(w, out)
		c.Notify()
	}))
	t.Cleanup(srv.Close)
	return c, srv.URL
}

func (c *fakeController) units() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]string, len(c.posts))
	for i, p := range c.posts {
		out[i] = p.unit
	}
	return out
}

func (c *fakeController) setAnswer(f func(unit string) (int, string)) {
	c.mu.Lock()
	c.answer = f
	c.mu.Unlock()
}

func startForwarder(t *testing.T, url string) (*Forwarder, *clocktest.Fake) {
	t.Helper()
	clk := clocktest.New(time.Unix(1_700_000_000, 0))
	f := New(url, clk)
	ctx := t.Context()
	done := make(chan struct{})
	go func() { f.Run(ctx); close(done) }()
	t.Cleanup(func() { <-done })
	return f, clk
}

func awaitTold(t *testing.T, f *Forwarder, unit string) {
	t.Helper()
	await.Until(t, "the controller to confirm "+unit, func() bool { return f.Told() == unit },
		func() any { return f.Told() }, f)
}

func awaitBackoff(t *testing.T, clk *clocktest.Fake, d time.Duration) {
	t.Helper()
	await.Until(t, fmt.Sprintf("a %s retry backoff", d), func() bool { return slices.Contains(clk.Pending(), d) },
		func() any { return clk.Pending() }, clk)
}

// #1009: the twin's unit reaches the controller's set_temperature_unit as the
// contract's value.
func TestForwarder_TellsTheControllerTheUnit(t *testing.T) {
	ctrl, url := newFakeController(t)
	f, _ := startForwarder(t, url+"/")

	f.Desired("celsius")
	awaitTold(t, f, "celsius")

	ctrl.mu.Lock()
	got := ctrl.posts
	ctrl.mu.Unlock()
	want := []post{{http.MethodPost, CommandPath, "application/json", "celsius"}}
	if !slices.Equal(got, want) {
		t.Fatalf("requests = %+v, want %+v", got, want)
	}

	f.Desired("fahrenheit")
	awaitTold(t, f, "fahrenheit")
	if got := ctrl.units(); !slices.Equal(got, []string{"celsius", "fahrenheit"}) {
		t.Fatalf("units sent = %v", got)
	}
}

// The same unit again (a twin re-read on reconnect) is not sent again once the
// controller confirmed it.
func TestForwarder_ConfirmedUnitIsNotSentAgain(t *testing.T) {
	ctrl, url := newFakeController(t)
	f, _ := startForwarder(t, url)

	f.Desired("celsius")
	awaitTold(t, f, "celsius")
	f.Desired("celsius")
	// A different unit after it proves the repeat was processed.
	f.Desired("fahrenheit")
	awaitTold(t, f, "fahrenheit")
	if got := ctrl.units(); !slices.Equal(got, []string{"celsius", "fahrenheit"}) {
		t.Fatalf("units sent = %v, want celsius once then fahrenheit", got)
	}
}

// A unit that is not the contract's is never sent.
func TestForwarder_IgnoresAValueThatIsNotAUnit(t *testing.T) {
	ctrl, url := newFakeController(t)
	f, _ := startForwarder(t, url)

	f.Desired("kelvin")
	f.Desired("")
	f.Desired("celsius")
	awaitTold(t, f, "celsius")
	if got := ctrl.units(); !slices.Equal(got, []string{"celsius"}) {
		t.Fatalf("units sent = %v, want only celsius", got)
	}
}

// The controller may start after the pusher: an unconfirmed unit is sent again
// after a backoff that doubles, until the controller answers.
func TestForwarder_RetriesUntilTheControllerAnswers(t *testing.T) {
	ctrl, url := newFakeController(t)
	ctrl.setAnswer(func(string) (int, string) { return http.StatusServiceUnavailable, "starting" })
	f, clk := startForwarder(t, url)

	f.Desired("celsius")
	awaitBackoff(t, clk, MinBackoff)
	if f.Told() != "" {
		t.Fatalf("told = %q after a 503", f.Told())
	}
	clk.Advance(MinBackoff)
	awaitBackoff(t, clk, 2*MinBackoff)
	if n := len(ctrl.units()); n != 2 {
		t.Fatalf("attempts = %d, want 2", n)
	}

	ctrl.setAnswer(func(unit string) (int, string) {
		return http.StatusOK, controllerResult(map[string]any{"temperatureUnit": unit, "saved": false})
	})
	clk.Advance(2 * MinBackoff)
	awaitTold(t, f, "celsius")
	if got := ctrl.units(); !slices.Equal(got, []string{"celsius", "celsius", "celsius"}) {
		t.Fatalf("units sent = %v", got)
	}
}

// The backoff stops doubling at MaxBackoff.
func TestForwarder_BackoffIsCapped(t *testing.T) {
	ctrl, url := newFakeController(t)
	ctrl.setAnswer(func(string) (int, string) {
		return http.StatusOK, controllerResult(map[string]any{"error": "temperatureUnit must be fahrenheit or celsius"})
	})
	f, clk := startForwarder(t, url)

	f.Desired("celsius")
	for _, d := range []time.Duration{1, 2, 4, 8, 16, 30, 30} {
		awaitBackoff(t, clk, d*time.Second)
		clk.Advance(d * time.Second)
	}
	awaitBackoff(t, clk, MaxBackoff)
	if f.Told() != "" {
		t.Fatalf("an error answer was taken as confirmed: told = %q", f.Told())
	}
}

// An answer that does not name the unit sent is not a confirmation.
func TestForwarder_AnswerMustNameTheUnit(t *testing.T) {
	for name, answer := range map[string]string{
		"other unit":      controllerResult(map[string]any{"temperatureUnit": "fahrenheit"}),
		"no result":       `{}`,
		"result not json": `{"result":"ok"}`,
		"not json":        `<html>`,
	} {
		t.Run(name, func(t *testing.T) {
			ctrl, url := newFakeController(t)
			ctrl.setAnswer(func(string) (int, string) { return http.StatusOK, answer })
			f, clk := startForwarder(t, url)
			f.Desired("celsius")
			awaitBackoff(t, clk, MinBackoff)
			if f.Told() != "" {
				t.Fatalf("told = %q after %s", f.Told(), answer)
			}
		})
	}
}

// A newer unit while waiting out the backoff replaces the old one and is sent
// at once, without waiting for the backoff.
func TestForwarder_NewerUnitReplacesOneStillWaiting(t *testing.T) {
	ctrl, url := newFakeController(t)
	ctrl.setAnswer(func(unit string) (int, string) {
		if unit == "celsius" {
			return http.StatusServiceUnavailable, "busy"
		}
		return http.StatusOK, controllerResult(map[string]any{"temperatureUnit": unit})
	})
	f, clk := startForwarder(t, url)

	f.Desired("celsius")
	awaitBackoff(t, clk, MinBackoff)
	f.Desired("fahrenheit")
	awaitTold(t, f, "fahrenheit")
	if got := ctrl.units(); !slices.Equal(got, []string{"celsius", "fahrenheit"}) {
		t.Fatalf("units sent = %v", got)
	}
	// Nothing is left to send: the backoff timer was stopped and no retry of
	// celsius follows; only fahrenheit's refresh waits.
	await.Until(t, "only the refresh timer", func() bool { return slices.Equal(clk.Pending(), []time.Duration{Refresh}) },
		func() any { return clk.Pending() }, clk)
}

// #1019: the wake-up is atomic with the unit. Reading the unit spends the
// wake-up that unit queued, so a wake-up left after pending is only ever for
// a newer unit; Run's backoff never takes a stale one as "a newer unit" and
// re-sends a unit the controller just refused.
func TestForwarder_PendingSpendsTheWakeUpOfTheUnitItReads(t *testing.T) {
	f := New("http://controller.invalid", clocktest.New(time.Unix(1_700_000_000, 0)))

	f.Desired("celsius")
	if unit, ok := f.pending(); unit != "celsius" || !ok {
		t.Fatalf("pending = %q, %v, want celsius, true", unit, ok)
	}
	select {
	case <-f.wake:
		t.Fatal("a wake-up is still queued for celsius after pending read it")
	default:
	}

	f.Desired("fahrenheit")
	select {
	case <-f.wake:
	default:
		t.Fatal("no wake-up queued for fahrenheit, a unit newer than the one pending read")
	}
}

// A controller that restarted on its own shows its saved unit as "last known"
// until told: a confirmed unit is told again every Refresh, and a refresh the
// controller does not confirm is retried with the backoff.
func TestForwarder_ConfirmedUnitIsRefreshed(t *testing.T) {
	ctrl, url := newFakeController(t)
	f, clk := startForwarder(t, url)

	f.Desired("celsius")
	awaitTold(t, f, "celsius")
	awaitBackoff(t, clk, Refresh)
	clk.Advance(Refresh)
	await.Until(t, "celsius told again", func() bool { return slices.Equal(ctrl.units(), []string{"celsius", "celsius"}) },
		func() any { return ctrl.units() }, ctrl)
	awaitBackoff(t, clk, Refresh)
	if f.Told() != "celsius" {
		t.Fatalf("told = %q after a confirmed refresh", f.Told())
	}

	// The controller is restarting: the refresh fails and is retried after
	// MinBackoff, not after another Refresh.
	ctrl.setAnswer(func(string) (int, string) { return http.StatusServiceUnavailable, "starting" })
	clk.Advance(Refresh)
	awaitBackoff(t, clk, MinBackoff)
	if f.Told() != "" {
		t.Fatalf("told = %q after a failed refresh", f.Told())
	}
	ctrl.setAnswer(func(unit string) (int, string) {
		return http.StatusOK, controllerResult(map[string]any{"temperatureUnit": unit})
	})
	clk.Advance(MinBackoff)
	awaitTold(t, f, "celsius")
	if got := ctrl.units(); !slices.Equal(got, []string{"celsius", "celsius", "celsius", "celsius"}) {
		t.Fatalf("units sent = %v", got)
	}
}

// An unreachable controller (not started yet) is retried like a refusal.
func TestForwarder_UnreachableControllerIsRetried(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	url := srv.URL
	srv.Close()
	f, clk := startForwarder(t, url)
	f.Desired("celsius")
	awaitBackoff(t, clk, MinBackoff)
	if f.Told() != "" {
		t.Fatalf("told = %q", f.Told())
	}
}

// logLines captures the standard logger's output for one test.
type logLines struct {
	mu  sync.Mutex
	buf strings.Builder
}

func (l *logLines) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

func (l *logLines) count(msg string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return strings.Count(l.buf.String(), msg)
}

func captureLogs(t *testing.T) *logLines {
	t.Helper()
	l := &logLines{}
	std := logrus.StandardLogger()
	out := std.Out
	std.SetOutput(l)
	t.Cleanup(func() { std.SetOutput(out) })
	return l
}

// The runbook greps for the confirmation line: it is logged when the
// controller confirms a unit that was not confirmed (a new unit, or one whose
// refresh failed), not on every refresh. captureLogs swaps logrus's global
// output, so this test must not run in parallel.
func TestForwarder_LogsTheConfirmationNotEachRefresh(t *testing.T) {
	const shown = "unitsync: the controller shows the Device's temperature unit"
	logs := captureLogs(t)
	ctrl, url := newFakeController(t)
	f, clk := startForwarder(t, url)

	f.Desired("celsius")
	awaitTold(t, f, "celsius")
	awaitBackoff(t, clk, Refresh)
	clk.Advance(Refresh)
	await.Until(t, "celsius told again", func() bool { return len(ctrl.units()) == 2 },
		func() any { return ctrl.units() }, ctrl)
	awaitBackoff(t, clk, Refresh)
	if n := logs.count(shown); n != 1 {
		t.Fatalf("%q logged %d times after a confirmation and a refresh, want 1", shown, n)
	}

	// Run sets Told before it logs, so wait for the line itself (Run
	// signals after logging).
	f.Desired("fahrenheit")
	await.Until(t, "the second unit's confirmation logged", func() bool { return logs.count(shown) == 2 },
		func() any { return logs.count(shown) }, f)

	// A refresh the controller does not take, then one it does: the
	// controller may have restarted, so the confirmation is logged again.
	ctrl.setAnswer(func(string) (int, string) { return http.StatusServiceUnavailable, "starting" })
	awaitBackoff(t, clk, Refresh)
	clk.Advance(Refresh)
	awaitBackoff(t, clk, MinBackoff)
	ctrl.setAnswer(func(unit string) (int, string) {
		return http.StatusOK, controllerResult(map[string]any{"temperatureUnit": unit})
	})
	clk.Advance(MinBackoff)
	await.Until(t, "the confirmation logged again after a failed refresh", func() bool { return logs.count(shown) == 3 },
		func() any { return logs.count(shown) }, f)
}
