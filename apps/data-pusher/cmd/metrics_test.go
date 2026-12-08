package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"go.opentelemetry.io/otel/sdk/metric/metricdata"
	"go.opentelemetry.io/otel/trace/noop"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/await"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock/clocktest"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry/telemetrytest"
)

// testMetrics is a recorder for tests that do not look at the metrics.
func testMetrics(t *testing.T) *telemetry.Metrics {
	t.Helper()
	return telemetrytest.New(t).Metrics("test-device", clocktest.New(time.Unix(0, 0)))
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
