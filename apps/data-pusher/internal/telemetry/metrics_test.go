package telemetry

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric/noop"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock/clocktest"
)

var metricsClockStart = time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)

func newTestMetrics(t *testing.T, deviceID string) (*Metrics, *sdkmetric.ManualReader, *clocktest.Fake) {
	t.Helper()
	reader := sdkmetric.NewManualReader()
	mp := sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader))
	clk := clocktest.New(metricsClockStart)
	m, err := NewMetrics(mp, deviceID, clk)
	if err != nil {
		t.Fatalf("NewMetrics: %v", err)
	}
	return m, reader, clk
}

func collect(t *testing.T, reader *sdkmetric.ManualReader) map[string]metricdata.Metrics {
	t.Helper()
	var rm metricdata.ResourceMetrics
	if err := reader.Collect(context.Background(), &rm); err != nil {
		t.Fatalf("Collect: %v", err)
	}
	out := map[string]metricdata.Metrics{}
	for _, sm := range rm.ScopeMetrics {
		for _, m := range sm.Metrics {
			out[m.Name] = m
		}
	}
	return out
}

func attrsOf(set attribute.Set) map[attribute.Key]string {
	out := map[attribute.Key]string{}
	for _, kv := range set.ToSlice() {
		out[kv.Key] = kv.Value.Emit()
	}
	return out
}

func TestMetrics_StartCountsEachOperationByOutcomeWithDeviceID(t *testing.T) {
	m, reader, _ := newTestMetrics(t, "meatgeek3")

	m.Start(OpPoll)(nil)
	m.Start(OpPoll)(nil)
	m.Start(OpPoll)(errors.New("device returned status 500"))
	m.Start(OpPublish)(nil)
	m.Start(OpTwinApply)(errors.New("report failed"))

	got := collect(t, reader)[MetricOperations]
	sum, ok := got.Data.(metricdata.Sum[int64])
	if !ok {
		t.Fatalf("%s is %T, want a Sum[int64]", MetricOperations, got.Data)
	}
	if !sum.IsMonotonic {
		t.Errorf("%s must be a monotonic counter", MetricOperations)
	}
	counts := map[[2]string]int64{}
	for _, dp := range sum.DataPoints {
		a := attrsOf(dp.Attributes)
		if a[DimDeviceID] != "meatgeek3" {
			t.Errorf("data point %v has device.id %q, want meatgeek3", a, a[DimDeviceID])
		}
		counts[[2]string{a[AttrOperation], a[AttrOutcome]}] = dp.Value
	}
	want := map[[2]string]int64{
		{"poll", "success"}:     2,
		{"poll", "error"}:       1,
		{"publish", "success"}:  1,
		{"twin_apply", "error"}: 1,
	}
	if len(counts) != len(want) {
		t.Errorf("counts = %v, want %v", counts, want)
	}
	for k, v := range want {
		if counts[k] != v {
			t.Errorf("count %v = %d, want %d (all: %v)", k, counts[k], v, counts)
		}
	}
}

func TestMetrics_StartRecordsDurationOnTheClockInSeconds(t *testing.T) {
	m, reader, clk := newTestMetrics(t, "meatgeek3")

	done := m.Start(OpPublish)
	clk.Advance(1500 * time.Millisecond)
	done(nil)

	got := collect(t, reader)[MetricOperationDuration]
	if got.Unit != "s" {
		t.Errorf("unit = %q, want s", got.Unit)
	}
	hist, ok := got.Data.(metricdata.Histogram[float64])
	if !ok {
		t.Fatalf("%s is %T, want a Histogram[float64]", MetricOperationDuration, got.Data)
	}
	if len(hist.DataPoints) != 1 {
		t.Fatalf("got %d data points, want 1", len(hist.DataPoints))
	}
	dp := hist.DataPoints[0]
	if dp.Count != 1 || dp.Sum != 1.5 {
		t.Errorf("count=%d sum=%v, want 1 and 1.5", dp.Count, dp.Sum)
	}
	a := attrsOf(dp.Attributes)
	if a[AttrOperation] != "publish" || a[AttrOutcome] != "success" || a[DimDeviceID] != "meatgeek3" {
		t.Errorf("attributes = %v", a)
	}
}

func gaugeValue[N int64 | float64](t *testing.T, all map[string]metricdata.Metrics, name string) N {
	t.Helper()
	g, ok := all[name].Data.(metricdata.Gauge[N])
	if !ok {
		t.Fatalf("%s is %T, want a Gauge", name, all[name].Data)
	}
	if len(g.DataPoints) != 1 {
		t.Fatalf("%s has %d data points, want 1", name, len(g.DataPoints))
	}
	if d := attrsOf(g.DataPoints[0].Attributes)[DimDeviceID]; d != "meatgeek3" {
		t.Errorf("%s device.id = %q, want meatgeek3", name, d)
	}
	return g.DataPoints[0].Value
}

func TestMetrics_GaugesReadTheirSourcesAtEachCollection(t *testing.T) {
	m, reader, clk := newTestMetrics(t, "meatgeek3")
	var mu sync.Mutex
	state := QueueState{Depth: 3, Oldest: metricsClockStart.Add(-90 * time.Second)}
	up := true
	unregister, err := m.ObserveGauges(GaugeSources{
		Queue:     func() QueueState { mu.Lock(); defer mu.Unlock(); return state },
		Connected: func() bool { mu.Lock(); defer mu.Unlock(); return up },
	})
	if err != nil {
		t.Fatalf("ObserveGauges: %v", err)
	}

	all := collect(t, reader)
	if v := gaugeValue[int64](t, all, MetricQueueDepth); v != 3 {
		t.Errorf("depth = %d, want 3", v)
	}
	if v := gaugeValue[float64](t, all, MetricQueueOldestAge); v != 90 {
		t.Errorf("oldest age = %v, want 90", v)
	}
	if v := gaugeValue[int64](t, all, MetricIoTHubConnected); v != 1 {
		t.Errorf("connected = %d, want 1", v)
	}

	// The connection drops and the queue drains: the next collection says so.
	mu.Lock()
	state = QueueState{Depth: 0, Oldest: metricsClockStart.Add(-time.Hour)}
	up = false
	mu.Unlock()
	clk.Advance(time.Minute)

	all = collect(t, reader)
	if v := gaugeValue[int64](t, all, MetricQueueDepth); v != 0 {
		t.Errorf("depth = %d, want 0", v)
	}
	if v := gaugeValue[float64](t, all, MetricQueueOldestAge); v != 0 {
		t.Errorf("oldest age of an empty queue = %v, want 0", v)
	}
	if v := gaugeValue[int64](t, all, MetricIoTHubConnected); v != 0 {
		t.Errorf("connected = %d, want 0", v)
	}

	// Unregistered, the sources are no longer read.
	if err := unregister(); err != nil {
		t.Fatalf("unregister: %v", err)
	}
	all = collect(t, reader)
	if _, ok := all[MetricQueueDepth]; ok {
		t.Errorf("%s still collected after unregister", MetricQueueDepth)
	}
}

func TestMetrics_OldestAgeNeverNegative(t *testing.T) {
	m, reader, _ := newTestMetrics(t, "meatgeek3")
	// A reading stamped ahead of the clock (the clock stepped back).
	_, err := m.ObserveGauges(GaugeSources{
		Queue:     func() QueueState { return QueueState{Depth: 1, Oldest: metricsClockStart.Add(time.Minute)} },
		Connected: func() bool { return true },
	})
	if err != nil {
		t.Fatalf("ObserveGauges: %v", err)
	}
	if v := gaugeValue[float64](t, collect(t, reader), MetricQueueOldestAge); v != 0 {
		t.Errorf("oldest age = %v, want 0", v)
	}
}

func TestMetrics_ObserveGaugesRefusesAMissingSource(t *testing.T) {
	m, _, _ := newTestMetrics(t, "meatgeek3")
	if _, err := m.ObserveGauges(GaugeSources{Connected: func() bool { return true }}); err == nil {
		t.Error("ObserveGauges without a Queue source: want an error")
	}
	if _, err := m.ObserveGauges(GaugeSources{Queue: func() QueueState { return QueueState{} }}); err == nil {
		t.Error("ObserveGauges without a Connected source: want an error")
	}
}

// stubMetricExporter stands in for the collector's OTLP receiver.
type stubMetricExporter struct {
	mu          sync.Mutex
	exported    []metricdata.ResourceMetrics
	shutdownErr error // what Shutdown returns
}

func (s *stubMetricExporter) Temporality(k sdkmetric.InstrumentKind) metricdata.Temporality {
	return sdkmetric.DefaultTemporalitySelector(k)
}

func (s *stubMetricExporter) Aggregation(k sdkmetric.InstrumentKind) sdkmetric.Aggregation {
	return sdkmetric.DefaultAggregationSelector(k)
}

func (s *stubMetricExporter) Export(_ context.Context, rm *metricdata.ResourceMetrics) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.exported = append(s.exported, *rm)
	return nil
}

func (s *stubMetricExporter) ForceFlush(context.Context) error { return nil }
func (s *stubMetricExporter) Shutdown(context.Context) error   { return s.shutdownErr }

func withStubMetricExporter(t *testing.T) *stubMetricExporter {
	t.Helper()
	stub := &stubMetricExporter{}
	orig := newMetricExporter
	newMetricExporter = func(context.Context) (sdkmetric.Exporter, error) { return stub, nil }
	t.Cleanup(func() { newMetricExporter = orig })
	return stub
}

func TestSetupMetrics_NoOTLPEndpoint_IsNoOp(t *testing.T) {
	stub := withStubMetricExporter(t)
	for _, endpoint := range []string{"", "   "} {
		t.Setenv(EnvOTLPEndpoint, endpoint)
		mp, shutdown, err := SetupMetrics(context.Background())
		if err != nil {
			t.Fatalf("SetupMetrics(%q): %v", endpoint, err)
		}
		if _, ok := mp.(noop.MeterProvider); !ok {
			t.Errorf("SetupMetrics(%q) = %T, want the no-op provider", endpoint, mp)
		}
		shutdown()
	}
	if len(stub.exported) != 0 {
		t.Errorf("no endpoint, yet %d exports", len(stub.exported))
	}
}

func TestSetupMetrics_OTLPEndpointSet_ExportsWithTheResource(t *testing.T) {
	stub := withStubMetricExporter(t)
	t.Setenv(EnvOTLPEndpoint, "http://127.0.0.1:4318")
	t.Setenv("ENVIRONMENT", "dev")

	mp, shutdown, err := SetupMetrics(context.Background())
	if err != nil {
		t.Fatalf("SetupMetrics: %v", err)
	}
	m, err := NewMetrics(mp, "meatgeek3", clocktest.New(metricsClockStart))
	if err != nil {
		t.Fatalf("NewMetrics: %v", err)
	}
	m.Start(OpPoll)(nil)
	shutdown() // flushes

	stub.mu.Lock()
	defer stub.mu.Unlock()
	if len(stub.exported) == 0 {
		t.Fatal("shutdown exported nothing")
	}
	rm := stub.exported[0]
	res := attrsOf(*rm.Resource.Set())
	if res["service.name"] != "meatgeek-pusher" || res[DimEnvironment] != "dev" {
		t.Errorf("resource = %v, want service.name meatgeek-pusher and environment dev", res)
	}
	found := false
	for _, sm := range rm.ScopeMetrics {
		for _, metric := range sm.Metrics {
			found = found || metric.Name == MetricOperations
		}
	}
	if !found {
		t.Errorf("export has no %s", MetricOperations)
	}
}

// A shutdown that fails says so on stderr; one that succeeds says nothing.
func TestSetupMetrics_ShutdownReportsAFailedShutdown(t *testing.T) {
	stub := withStubMetricExporter(t)
	t.Setenv(EnvOTLPEndpoint, "http://127.0.0.1:4318")
	var out bytes.Buffer
	orig := shutdownErrors
	shutdownErrors = &out
	t.Cleanup(func() { shutdownErrors = orig })

	_, shutdown, err := SetupMetrics(context.Background())
	if err != nil {
		t.Fatalf("SetupMetrics: %v", err)
	}
	shutdown()
	if out.Len() != 0 {
		t.Errorf("a clean shutdown wrote %q", out.String())
	}

	stub.shutdownErr = errors.New("collector gone")
	_, shutdown, err = SetupMetrics(context.Background())
	if err != nil {
		t.Fatalf("SetupMetrics: %v", err)
	}
	shutdown()
	if !strings.Contains(out.String(), "collector gone") {
		t.Errorf("a failed shutdown wrote %q, want the error", out.String())
	}
}

func TestMetrics_UnknownOldestReadsAsZeroAge(t *testing.T) {
	m, reader, _ := newTestMetrics(t, "meatgeek3")
	_, err := m.ObserveGauges(GaugeSources{
		Queue:     func() QueueState { return QueueState{Depth: 2} },
		Connected: func() bool { return true },
	})
	if err != nil {
		t.Fatalf("ObserveGauges: %v", err)
	}
	all := collect(t, reader)
	if v := gaugeValue[float64](t, all, MetricQueueOldestAge); v != 0 {
		t.Errorf("oldest age = %v, want 0", v)
	}
	if v := gaugeValue[int64](t, all, MetricQueueDepth); v != 2 {
		t.Errorf("depth = %d, want 2", v)
	}
}
