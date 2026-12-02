package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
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

// failingClient fails every publish with err while err is set.
type failingClient struct {
	*iothub.MockClient
	mu  sync.Mutex
	err error
}

func (c *failingClient) PublishTelemetry(ctx context.Context, payload []byte, properties map[string]string) error {
	c.mu.Lock()
	err := c.err
	c.mu.Unlock()
	if err != nil {
		return err
	}
	return c.MockClient.PublishTelemetry(ctx, payload, properties)
}

// Each publish attempt is one publish operation: a refused publish counts as
// an error and its retry, once IoT Hub takes it, as a success.
func TestRunPublisher_RecordsREDMetrics(t *testing.T) {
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
	client := &failingClient{MockClient: iothub.NewMockClient(), err: errors.New("iothub: not connected")}
	ctx, cancel := context.WithCancel(await.Context(t))
	done := make(chan struct{})
	go func() {
		runPublisher(ctx, q, client, "meatgeek3", noop.NewTracerProvider().Tracer(""), r.Metrics("meatgeek3", clocktest.New(time.Unix(0, 0))))
		close(done)
	}()
	defer func() { cancel(); <-done }()

	await.Until(t, "a failed publish", func() bool { return r.Count(telemetry.OpPublish, telemetry.OutcomeError) >= 1 },
		func() any { return r.Operations() }, r)
	client.mu.Lock()
	client.err = nil
	client.mu.Unlock()
	await.Until(t, "the retried publish", func() bool { return r.Count(telemetry.OpPublish, telemetry.OutcomeSuccess) == 1 },
		func() any { return r.Operations() }, r)
	for _, p := range r.Operations() {
		if p.DeviceID != "meatgeek3" {
			t.Errorf("data point %+v not tagged with the Device id", p)
		}
	}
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
