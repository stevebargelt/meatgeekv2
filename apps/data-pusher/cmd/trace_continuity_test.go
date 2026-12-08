package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock/clocktest"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/collector"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/iothub"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry/telemetrytest"

	"go.opentelemetry.io/otel"
)

// traceIDOf extracts the 32-hex trace-id field from a W3C traceparent string
// (form "00-<traceid>-<spanid>-<flags>"). Returns "" for malformed input.
func traceIDOf(traceparent string) string {
	if len(traceparent) < 35 {
		return ""
	}
	return traceparent[3:35]
}

// TestTraceContinuity_EndToEnd_OneTracePerReading is the MG-33 F2 join test,
// through run's own wiring: the REAL collector (against an httptest
// device-controller) feeds addReadings, which hands each sample to the Reading
// outbox, whose Run publishes it. ONE trace id spans every hop of a reading:
//
//	poll span
//	  == traceparent injected on the device-controller request
//	  == the Reading's traceparent (addReadings' mapping of the sample)
//	  == IoT Hub message traceparent property
//
// The outbox's own tests cover the hops inside it (the persisted record, a
// reopen). Two polls give two DISTINCT traces, not one per process.
func TestTraceContinuity_EndToEnd_OneTracePerReading(t *testing.T) {
	shutdown, err := telemetry.SetupTracing(context.Background())
	if err != nil {
		t.Fatalf("SetupTracing: %v", err)
	}
	defer shutdown()
	tracer := otel.Tracer("meatgeek-pusher-trace-continuity-test")

	// device-controller stand-in: it records the `traceparent` the collector
	// injects on each get_status request and replies with a valid gobot
	// {"result":"<V1Status json>"} envelope so the poll succeeds.
	var (
		mu             sync.Mutex
		reqTraceparent []string
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		reqTraceparent = append(reqTraceparent, r.Header.Get("traceparent"))
		mu.Unlock()
		_, _ = w.Write([]byte(`{"result":"{}"}`))
	}))
	defer server.Close()

	client := newSignalingClient()
	ob, _ := startOutbox(t, noCook{}, clocktest.New(time.Unix(0, 0)), tracer, "meatgeek3", client)

	// pollAndPublish runs one poll of a fresh collector through addReadings
	// into the outbox, and returns the request's and the message's
	// traceparents. The hour-long poll interval leaves Start's first poll as
	// the only one.
	pollAndPublish := func(n int) (reqTP, messageTP string) {
		c, err := collector.New(server.URL, time.Hour, tracer, telemetrytest.New(t).Metrics("meatgeek3", clocktest.New(time.Unix(0, 0))))
		if err != nil {
			t.Fatalf("collector.New: %v", err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		startErr := make(chan error, 1)
		go func() { startErr <- c.Start(ctx) }()
		added := make(chan struct{})
		go func() {
			addReadings(context.Background(), c.Samples(), ob)
			close(added)
		}()

		calls := waitPublishes(t, client, n)
		cancel()
		if err := <-startErr; err != nil && ctx.Err() == nil {
			t.Errorf("collector.Start: %v", err)
		}
		<-added

		mu.Lock()
		defer mu.Unlock()
		if len(reqTraceparent) != n {
			t.Fatalf("device-controller requests = %d, want %d", len(reqTraceparent), n)
		}
		messageTP = calls[n-1].Properties[iothub.TraceParentPropertyName]
		if messageTP == "" {
			t.Fatal("published IoT Hub message carried no traceparent property")
		}
		return reqTraceparent[n-1], messageTP
	}

	req1, msg1 := pollAndPublish(1)
	req2, msg2 := pollAndPublish(2)

	for _, c := range []struct{ name, req, msg string }{{"reading 1", req1, msg1}, {"reading 2", req2, msg2}} {
		if traceIDOf(c.req) == "" {
			t.Fatalf("%s: the device-controller request carried no traceparent (%q)", c.name, c.req)
		}
		if got, want := traceIDOf(c.msg), traceIDOf(c.req); got != want {
			t.Errorf("%s: message trace id = %q, want the poll's %q", c.name, got, want)
		}
	}
	if traceIDOf(req1) == traceIDOf(req2) {
		t.Errorf("two readings shared trace id %q: regressed to one trace per process", traceIDOf(req1))
	}
}
