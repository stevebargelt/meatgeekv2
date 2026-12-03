package telemetry

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp"
	"go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/metric/noop"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock"
)

// The pusher's RED metrics (#433 decision 7): rate, errors and duration of each
// Operation, plus the outbound queue and the IoT Hub connection as gauges.
// Every data point carries the Device id (device.id).
const (
	// MetricOperations counts Operations by operation and outcome.
	MetricOperations = "meatgeek.pusher.operations"
	// MetricOperationDuration is each Operation's duration in seconds, by
	// operation and outcome.
	MetricOperationDuration = "meatgeek.pusher.operation.duration"
	// MetricQueueDepth is the number of readings waiting in the outbound queue.
	MetricQueueDepth = "meatgeek.pusher.queue.depth"
	// MetricQueueOldestAge is the age in seconds of the oldest reading waiting
	// in the outbound queue: 0 when the queue is empty.
	MetricQueueOldestAge = "meatgeek.pusher.queue.oldest_age"
	// MetricIoTHubConnected is 1 while the IoT Hub connection is up, else 0.
	MetricIoTHubConnected = "meatgeek.pusher.iothub.connected"
)

// Attribute keys on the operation metrics.
const (
	AttrOperation = attribute.Key("operation")
	AttrOutcome   = attribute.Key("outcome")
)

// Outcome values of AttrOutcome.
const (
	OutcomeSuccess = "success"
	OutcomeError   = "error"
)

// Operation is one unit of the pusher's work that RED metrics measure.
type Operation string

const (
	// OpPoll is one poll of device-controller's status.
	OpPoll Operation = "poll"
	// OpPublish is one publish of a queued reading to IoT Hub.
	OpPublish Operation = "publish"
	// OpTwinApply is one application of desired twin properties: stored and
	// reported back to IoT Hub.
	OpTwinApply Operation = "twin_apply"
)

// durationBuckets (seconds) span a local HTTP poll (milliseconds) to a publish
// that waits out its 30 s timeout.
var durationBuckets = []float64{0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30}

// metricExportInterval is how often the periodic reader sends to the
// collector.
const metricExportInterval = 60 * time.Second

// SetupMetrics builds the pusher's MeterProvider. Like SetupTracing, the
// exporter is chosen only by OTEL_EXPORTER_OTLP_ENDPOINT:
//
//   - unset / blank -> a no-op provider: nothing is recorded or sent.
//   - set           -> an SDK provider that sends OTLP/HTTP to the endpoint's
//     /v1/metrics every 60 s, with the same resource as the spans.
//
// The returned shutdown func is always non-nil; it flushes what is pending.
func SetupMetrics(ctx context.Context) (metric.MeterProvider, func(), error) {
	if strings.TrimSpace(os.Getenv(EnvOTLPEndpoint)) == "" {
		return noop.NewMeterProvider(), func() {}, nil
	}
	res, err := newResource(ctx)
	if err != nil {
		return nil, nil, err
	}
	exporter, err := newMetricExporter(ctx)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to create metric exporter: %w", err)
	}
	mp := sdkmetric.NewMeterProvider(
		sdkmetric.WithResource(res),
		sdkmetric.WithReader(sdkmetric.NewPeriodicReader(exporter, sdkmetric.WithInterval(metricExportInterval))),
	)
	return mp, func() {
		if err := mp.Shutdown(context.Background()); err != nil {
			fmt.Fprintf(shutdownErrors, "Error shutting down meter provider: %v\n", err)
		}
	}, nil
}

// shutdownErrors is where SetupMetrics' shutdown reports a failed flush:
// stderr, as the tracer's does. A package var so tests can read it.
var shutdownErrors io.Writer = os.Stderr

// newMetricExporter builds the OTLP/HTTP metric exporter. It reads the
// endpoint from OTEL_EXPORTER_OTLP_ENDPOINT itself and does not dial until the
// first export. A package var so tests can stand in for the collector.
var newMetricExporter = func(ctx context.Context) (sdkmetric.Exporter, error) {
	return otlpmetrichttp.New(ctx)
}

// Metrics records the pusher's RED metrics for one Device. Safe for
// concurrent use.
type Metrics struct {
	meter      metric.Meter
	clock      clock.Clock
	device     attribute.KeyValue
	operations metric.Int64Counter
	duration   metric.Float64Histogram
}

// NewMetrics creates the operation instruments on mp, tagging every data
// point with deviceID and timing Operations on clk.
func NewMetrics(mp metric.MeterProvider, deviceID string, clk clock.Clock) (*Metrics, error) {
	meter := mp.Meter("meatgeek-pusher")
	operations, err := meter.Int64Counter(MetricOperations,
		metric.WithUnit("{operation}"),
		metric.WithDescription("Poll, publish and twin apply operations, by operation and outcome"))
	if err != nil {
		return nil, fmt.Errorf("create %s: %w", MetricOperations, err)
	}
	duration, err := meter.Float64Histogram(MetricOperationDuration,
		metric.WithUnit("s"),
		metric.WithDescription("Duration of poll, publish and twin apply operations, by operation and outcome"),
		metric.WithExplicitBucketBoundaries(durationBuckets...))
	if err != nil {
		return nil, fmt.Errorf("create %s: %w", MetricOperationDuration, err)
	}
	return &Metrics{
		meter:      meter,
		clock:      clk,
		device:     DimDeviceID.String(deviceID),
		operations: operations,
		duration:   duration,
	}, nil
}

// Start begins timing one op. Call the returned func once when it ends, with
// the error it ended with (nil for success): it counts the op and records its
// duration under that outcome.
func (m *Metrics) Start(op Operation) func(err error) {
	started := m.clock.Now()
	return func(err error) {
		outcome := OutcomeSuccess
		if err != nil {
			outcome = OutcomeError
		}
		attrs := metric.WithAttributes(m.device, AttrOperation.String(string(op)), AttrOutcome.String(outcome))
		ctx := context.Background()
		m.operations.Add(ctx, 1, attrs)
		m.duration.Record(ctx, m.clock.Now().Sub(started).Seconds(), attrs)
	}
}

// QueueState is what the queue gauges read: how many readings wait, and when
// the oldest of them was read. A zero Oldest means its age is unknown, and
// reads as 0; it is ignored when Depth is 0.
type QueueState struct {
	Depth  int
	Oldest time.Time
}

// GaugeSources are read each time the metrics are collected.
type GaugeSources struct {
	Queue     func() QueueState
	Connected func() bool
}

// ObserveGauges registers the queue depth, oldest-item age and IoT Hub
// connection gauges, read from src at each collection, until the returned
// unregister is called: call it before the sources stop being valid (the
// queue closes), so the final flush at shutdown does not read them. Both
// sources are required.
func (m *Metrics) ObserveGauges(src GaugeSources) (unregister func() error, err error) {
	if src.Queue == nil || src.Connected == nil {
		return nil, errors.New("telemetry: ObserveGauges needs both a Queue and a Connected source")
	}
	depth, err := m.meter.Int64ObservableGauge(MetricQueueDepth,
		metric.WithUnit("{reading}"),
		metric.WithDescription("Readings waiting in the outbound queue"))
	if err != nil {
		return nil, fmt.Errorf("create %s: %w", MetricQueueDepth, err)
	}
	age, err := m.meter.Float64ObservableGauge(MetricQueueOldestAge,
		metric.WithUnit("s"),
		metric.WithDescription("Age of the oldest reading waiting in the outbound queue; 0 when empty"))
	if err != nil {
		return nil, fmt.Errorf("create %s: %w", MetricQueueOldestAge, err)
	}
	connected, err := m.meter.Int64ObservableGauge(MetricIoTHubConnected,
		metric.WithUnit("1"),
		metric.WithDescription("1 while the IoT Hub connection is up, else 0"))
	if err != nil {
		return nil, fmt.Errorf("create %s: %w", MetricIoTHubConnected, err)
	}
	attrs := metric.WithAttributes(m.device)
	reg, err := m.meter.RegisterCallback(func(_ context.Context, o metric.Observer) error {
		q := src.Queue()
		o.ObserveInt64(depth, int64(q.Depth), attrs)
		oldest := 0.0
		if q.Depth > 0 && !q.Oldest.IsZero() {
			oldest = max(m.clock.Now().Sub(q.Oldest).Seconds(), 0)
		}
		o.ObserveFloat64(age, oldest, attrs)
		up := int64(0)
		if src.Connected() {
			up = 1
		}
		o.ObserveInt64(connected, up, attrs)
		return nil
	}, depth, age, connected)
	if err != nil {
		return nil, fmt.Errorf("register gauge callback: %w", err)
	}
	return reg.Unregister, nil
}
