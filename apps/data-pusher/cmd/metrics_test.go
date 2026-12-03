package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"go.opentelemetry.io/otel/sdk/metric/metricdata"
	"go.opentelemetry.io/otel/trace/noop"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/await"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock/clocktest"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/iothub"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/queue"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry/telemetrytest"
)

// testMetrics is a recorder for tests that do not look at the metrics.
func testMetrics(t *testing.T) *telemetry.Metrics {
	t.Helper()
	return telemetrytest.New(t).Metrics("test-device", clocktest.New(time.Unix(0, 0)))
}

// refusingClient stands in for iothub.AzureClient while IoT Hub refuses
// publishes: PublishTelemetry fails with err, and Connected is false as the
// real client's is when it cannot publish.
type refusingClient struct {
	*iothub.MockClient
	err error
}

func (c *refusingClient) PublishTelemetry(context.Context, []byte, map[string]string) error {
	return c.err
}

func (c *refusingClient) Connected() bool { return false }

// publishOnce runs runPublisher over a queue holding one reading until it has
// recorded one publish with outcome, then stops it. It never waits out
// publishRetryDelay, which is real time.
func publishOnce(t *testing.T, client publishClient, outcome string) *telemetrytest.Reader {
	t.Helper()
	q, err := queue.Open(t.TempDir(), queue.Options{})
	if err != nil {
		t.Fatalf("queue.Open: %v", err)
	}
	defer q.Close()
	rec, _ := json.Marshal(queueRecord{Timestamp: time.Unix(1_700_000_000, 0).UTC(), Seq: 1, Payload: mustReading(t, "")})
	if err := q.Enqueue(rec); err != nil {
		t.Fatalf("Enqueue: %v", err)
	}

	r := telemetrytest.New(t)
	ctx, cancel := context.WithCancel(await.Context(t))
	done := make(chan struct{})
	go func() {
		runPublisher(ctx, q, client, "meatgeek3", noop.NewTracerProvider().Tracer(""), r.Metrics("meatgeek3", clocktest.New(time.Unix(0, 0))))
		close(done)
	}()
	defer func() { cancel(); <-done }()

	await.Until(t, "a publish with outcome "+outcome, func() bool { return r.Count(telemetry.OpPublish, outcome) >= 1 },
		func() any { return r.Operations() }, r)
	for _, p := range r.Operations() {
		if p.DeviceID != "meatgeek3" {
			t.Errorf("data point %+v not tagged with the Device id", p)
		}
	}
	return r
}

// Each publish attempt is one publish operation: one IoT Hub refuses counts
// as an error, one it takes as a success.
func TestRunPublisher_RecordsREDMetrics(t *testing.T) {
	t.Run("refused", func(t *testing.T) {
		r := publishOnce(t, &refusingClient{MockClient: iothub.NewMockClient(), err: errors.New("iothub: not connected")}, telemetry.OutcomeError)
		if n := r.Count(telemetry.OpPublish, telemetry.OutcomeSuccess); n != 0 {
			t.Errorf("successes = %d, want 0", n)
		}
	})
	t.Run("taken", func(t *testing.T) {
		r := publishOnce(t, iothub.NewMockClient(), telemetry.OutcomeSuccess)
		if n := r.Count(telemetry.OpPublish, telemetry.OutcomeError); n != 0 {
			t.Errorf("errors = %d, want 0", n)
		}
	})
}

func TestQueueState_DepthAndTheOldestReadingsTime(t *testing.T) {
	q, err := queue.Open(t.TempDir(), queue.Options{})
	if err != nil {
		t.Fatalf("queue.Open: %v", err)
	}
	defer q.Close()
	if got := queueState(q); got != (telemetry.QueueState{}) {
		t.Errorf("empty queue: %+v, want the zero state", got)
	}

	first := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	for i, ts := range []time.Time{first, first.Add(5 * time.Second)} {
		rec, _ := json.Marshal(queueRecord{Timestamp: ts, Seq: uint64(i + 1), Payload: mustReading(t, "")})
		if err := q.Enqueue(rec); err != nil {
			t.Fatalf("Enqueue: %v", err)
		}
	}
	got := queueState(q)
	if got.Depth != 2 || !got.Oldest.Equal(first) {
		t.Errorf("queueState = %+v, want depth 2 and oldest %v", got, first)
	}
}

func TestQueueState_UndecodableHeadHasNoAge(t *testing.T) {
	q, err := queue.Open(t.TempDir(), queue.Options{})
	if err != nil {
		t.Fatalf("queue.Open: %v", err)
	}
	defer q.Close()
	if err := q.Enqueue([]byte("not json")); err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if got := queueState(q); got.Depth != 1 || !got.Oldest.IsZero() {
		t.Errorf("queueState = %+v, want depth 1 and a zero Oldest", got)
	}
}

// run wires the metrics end to end: a poll, a publish, and the three gauges,
// every one tagged with the Device id.
func TestRun_RecordsREDMetricsAndGauges(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"result":"{}"}`))
	}))
	t.Cleanup(srv.Close)

	dir := t.TempDir()
	cfg := Config{
		DeviceURL:            srv.URL,
		PollInterval:         time.Hour, // only Start's first poll
		MockIoT:              true,
		MockDeviceID:         "meatgeek3",
		QueueDir:             filepath.Join(dir, "queue"),
		CookSessionStatePath: filepath.Join(dir, "cook.json"),
	}
	r := telemetrytest.New(t)
	ctx, cancel := context.WithCancel(await.Context(t))
	runErr := make(chan error, 1)
	go func() { runErr <- run(ctx, cfg, noop.NewTracerProvider().Tracer(""), r.Provider()) }()

	await.Until(t, "a poll and a publish", func() bool {
		return r.Count(telemetry.OpPoll, telemetry.OutcomeSuccess) == 1 && r.Count(telemetry.OpPublish, telemetry.OutcomeSuccess) == 1
	}, func() any { return r.Operations() }, r)

	all := r.Collect()
	for _, name := range []string{telemetry.MetricQueueDepth, telemetry.MetricIoTHubConnected} {
		g, ok := all[name].Data.(metricdata.Gauge[int64])
		if !ok || len(g.DataPoints) != 1 {
			t.Fatalf("%s = %+v, want one int64 gauge point", name, all[name].Data)
		}
		if v, _ := g.DataPoints[0].Attributes.Value(telemetry.DimDeviceID); v.AsString() != "meatgeek3" {
			t.Errorf("%s device.id = %q, want meatgeek3", name, v.AsString())
		}
	}
	if g := all[telemetry.MetricIoTHubConnected].Data.(metricdata.Gauge[int64]); g.DataPoints[0].Value != 1 {
		t.Errorf("connected = %d, want 1 under --mock-iot", g.DataPoints[0].Value)
	}
	if _, ok := all[telemetry.MetricQueueOldestAge].Data.(metricdata.Gauge[float64]); !ok {
		t.Errorf("%s missing", telemetry.MetricQueueOldestAge)
	}

	cancel()
	if err := <-runErr; err != nil {
		t.Fatalf("run: %v", err)
	}
}
