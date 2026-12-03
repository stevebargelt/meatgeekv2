// Package telemetrytest is an in-memory metrics reader for tests of code that
// records the pusher's RED metrics. It is an await.Source: it signals after
// every operation is recorded, so a test waits for a count instead of
// guessing when the code under test got there.
package telemetrytest

import (
	"context"
	"testing"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/await"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry"
)

// Reader holds the SDK's manual reader behind a MeterProvider that signals
// after each histogram record (the last step of an operation).
type Reader struct {
	await.Signal
	t      testing.TB
	reader *sdkmetric.ManualReader
	mp     metric.MeterProvider
}

// New returns a Reader with nothing recorded.
func New(t testing.TB) *Reader {
	t.Helper()
	r := &Reader{t: t, reader: sdkmetric.NewManualReader()}
	r.mp = signallingProvider{
		MeterProvider: sdkmetric.NewMeterProvider(sdkmetric.WithReader(r.reader)),
		sig:           &r.Signal,
	}
	return r
}

// Metrics returns telemetry.Metrics for deviceID recording into r.
func (r *Reader) Metrics(deviceID string, clk clock.Clock) *telemetry.Metrics {
	r.t.Helper()
	m, err := telemetry.NewMetrics(r.mp, deviceID, clk)
	if err != nil {
		r.t.Fatalf("telemetry.NewMetrics: %v", err)
	}
	return m
}

// Provider is the MeterProvider recording into r, for code that builds its
// own telemetry.Metrics.
func (r *Reader) Provider() metric.MeterProvider { return r.mp }

// Collect reads every metric recorded so far, by name.
func (r *Reader) Collect() map[string]metricdata.Metrics {
	r.t.Helper()
	var rm metricdata.ResourceMetrics
	if err := r.reader.Collect(context.Background(), &rm); err != nil {
		r.t.Fatalf("collect metrics: %v", err)
	}
	out := map[string]metricdata.Metrics{}
	for _, sm := range rm.ScopeMetrics {
		for _, m := range sm.Metrics {
			out[m.Name] = m
		}
	}
	return out
}

// Point is one operation-count data point.
type Point struct {
	DeviceID, Operation, Outcome string
	Count                        int64
}

// Operations returns the operation counter's data points.
func (r *Reader) Operations() []Point {
	r.t.Helper()
	sum, ok := r.Collect()[telemetry.MetricOperations].Data.(metricdata.Sum[int64])
	if !ok {
		return nil
	}
	var out []Point
	for _, dp := range sum.DataPoints {
		out = append(out, Point{
			DeviceID:  value(dp.Attributes, telemetry.DimDeviceID),
			Operation: value(dp.Attributes, telemetry.AttrOperation),
			Outcome:   value(dp.Attributes, telemetry.AttrOutcome),
			Count:     dp.Value,
		})
	}
	return out
}

// Count is how many op operations ended with outcome, for any Device.
func (r *Reader) Count(op telemetry.Operation, outcome string) int64 {
	r.t.Helper()
	var n int64
	for _, p := range r.Operations() {
		if p.Operation == string(op) && p.Outcome == outcome {
			n += p.Count
		}
	}
	return n
}

func value(set attribute.Set, key attribute.Key) string {
	v, _ := set.Value(key)
	return v.Emit()
}

// signallingProvider wraps the SDK's provider so its histograms notify sig
// after each Record.
type signallingProvider struct {
	metric.MeterProvider
	sig *await.Signal
}

func (p signallingProvider) Meter(name string, opts ...metric.MeterOption) metric.Meter {
	return signallingMeter{Meter: p.MeterProvider.Meter(name, opts...), sig: p.sig}
}

type signallingMeter struct {
	metric.Meter
	sig *await.Signal
}

func (m signallingMeter) Float64Histogram(name string, opts ...metric.Float64HistogramOption) (metric.Float64Histogram, error) {
	h, err := m.Meter.Float64Histogram(name, opts...)
	return signallingHistogram{Float64Histogram: h, sig: m.sig}, err
}

type signallingHistogram struct {
	metric.Float64Histogram
	sig *await.Signal
}

func (h signallingHistogram) Record(ctx context.Context, v float64, opts ...metric.RecordOption) {
	h.Float64Histogram.Record(ctx, v, opts...)
	h.sig.Notify()
}
