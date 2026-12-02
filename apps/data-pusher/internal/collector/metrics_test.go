package collector

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"go.opentelemetry.io/otel/trace/noop"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/await"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock/clocktest"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry/telemetrytest"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/wire"
)

// testMetrics is a recorder for tests that do not look at the metrics.
func testMetrics(t *testing.T) *telemetry.Metrics {
	t.Helper()
	return telemetrytest.New(t).Metrics("test-device", clocktest.New(time.Unix(0, 0)))
}

func TestNew_RequiresMetrics(t *testing.T) {
	if _, err := New("http://device.local:3000", time.Second, noop.NewTracerProvider().Tracer(""), nil); err == nil {
		t.Error("New without metrics: want an error")
	}
}

// Each poll of device-controller is one poll operation: a status it can
// read is a success, anything else (here a 500) an error.
func TestPoll_RecordsREDMetrics(t *testing.T) {
	var polls atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if polls.Add(1)%2 == 0 {
			http.Error(w, "probe bus busy", http.StatusInternalServerError)
			return
		}
		_, _ = w.Write(gobotResponseFor(t, wire.V1Status{}))
	}))
	t.Cleanup(srv.Close)

	r := telemetrytest.New(t)
	c, err := New(srv.URL, time.Hour, noop.NewTracerProvider().Tracer(""), r.Metrics("meatgeek3", clocktest.New(time.Unix(0, 0))))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	ctx, cancel := context.WithCancel(await.Context(t))
	t.Cleanup(cancel)
	go func() {
		for range c.Samples() {
		}
	}()

	if err := c.pollOnce(ctx); err != nil {
		t.Fatalf("first poll: %v", err)
	}
	if err := c.pollOnce(ctx); err == nil {
		t.Fatal("second poll: want the 500 as an error")
	}
	if err := c.pollOnce(ctx); err != nil {
		t.Fatalf("third poll: %v", err)
	}

	if n := r.Count(telemetry.OpPoll, telemetry.OutcomeSuccess); n != 2 {
		t.Errorf("poll successes = %d, want 2 (%+v)", n, r.Operations())
	}
	if n := r.Count(telemetry.OpPoll, telemetry.OutcomeError); n != 1 {
		t.Errorf("poll errors = %d, want 1 (%+v)", n, r.Operations())
	}
	for _, p := range r.Operations() {
		if p.DeviceID != "meatgeek3" {
			t.Errorf("data point %+v not tagged with the Device id", p)
		}
	}
}
