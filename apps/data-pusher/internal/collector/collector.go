// Package collector polls the device-controller's local HTTP API on a fixed
// interval and emits each successful poll's V1Status onto an outbound
// Samples channel.
//
// Architectural note (ticket #5): per the all-through-queue model, the
// collector is a PURE PRODUCER — it never touches IoT Hub directly, never
// owns cook-session state, and never mints message ids. Consumers (the
// main package's queue runner) read from Samples() and own those concerns.
// This decoupling lets the disk-backed queue be the single writer to
// IoT Hub and eliminates the race window the previous design had between
// "set active cook id" and "in-flight poll".
package collector

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"github.com/sirupsen/logrus"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/trace"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/wire"
)

// Sample is what the collector emits on each successful poll. The producer
// (collector) is decoupled from the IoT-Hub-bound publisher (queue runner);
// the consumer owns wire mapping, cookId enrichment, and message-id minting.
type Sample struct {
	// Status is the raw V1 shape received from the device-controller. The
	// queue runner is responsible for mapping V1 -> V2 TemperatureReading
	// at enqueue time (so the active cookId is captured at the moment of
	// collection rather than at publish time).
	Status wire.V1Status

	// Timestamp is the wall-clock time the sample was observed by the
	// pusher (UTC). The queue runner threads this into wire.MintMessageId
	// so the message id stays stable across publish retries.
	Timestamp time.Time

	// Traceparent is the W3C trace context of the `collector.poll` span that
	// produced this sample, captured at poll time and carried forward so the
	// enqueuer can CONTINUE the same trace rather than mint a detached root.
	// This is the missing link in the per-reading end-to-end trace: the poll
	// span (and the traceparent injected on the device-controller request)
	// share this trace id, and the enqueuer/queue-record/publish/IoT-message
	// hops now continue it instead of starting fresh. The poll span ends when
	// pollOnce returns (before the sample is dequeued downstream), so the
	// linkage must ride on this persisted string, not on a live span handle.
	Traceparent string
}

// gobotCommandResponse is the {"result": "<json-string>"} envelope that
// gobot.io's HTTP API wraps every command handler in. The device-controller's
// get_status handler (internal/deviceapi) calls `json.Marshal(status)` and
// `return string(res)`,
// which gobot then JSON-encodes inside the "result" field, producing a
// JSON-encoded STRING (not a struct). The unwrap path is therefore: decode
// outer envelope -> read .Result -> json.Unmarshal that string into V1Status.
type gobotCommandResponse struct {
	Result string `json:"result"`
}

// Collector polls the device-controller on a fixed interval.
type Collector struct {
	deviceURL    string
	pollInterval time.Duration
	httpClient   *http.Client
	tracer       trace.Tracer
	metrics      *telemetry.Metrics
	samples      chan Sample
}

// New constructs a Collector. The samples buffer is small (16) so a slow
// downstream queue runner backpressures the poll loop rather than buffering
// arbitrarily many readings in memory. Each poll is counted and timed on
// metrics as a telemetry.OpPoll.
func New(deviceURL string, pollInterval time.Duration, tracer trace.Tracer, metrics *telemetry.Metrics) (*Collector, error) {
	if deviceURL == "" {
		return nil, fmt.Errorf("device URL is required")
	}
	if metrics == nil {
		return nil, fmt.Errorf("metrics are required")
	}
	return &Collector{
		deviceURL:    deviceURL,
		pollInterval: pollInterval,
		httpClient:   &http.Client{Timeout: 10 * time.Second},
		tracer:       tracer,
		metrics:      metrics,
		samples:      make(chan Sample, 16),
	}, nil
}

// Samples returns the channel the collector writes to. It is closed when
// Start returns.
func (c *Collector) Samples() <-chan Sample {
	return c.samples
}

// Start polls until ctx is cancelled. Returns ctx.Err() on shutdown. The
// samples channel is closed on return so downstream consumers can use
// `range` to drive their own shutdown.
func (c *Collector) Start(ctx context.Context) error {
	defer close(c.samples)

	logrus.WithFields(logrus.Fields{
		"deviceURL":    c.deviceURL,
		"pollInterval": c.pollInterval,
	}).Info("Starting temperature collection")

	ticker := time.NewTicker(c.pollInterval)
	defer ticker.Stop()

	c.pollOnce(ctx, logrus.WarnLevel, "Initial poll failed")

	for {
		select {
		case <-ctx.Done():
			logrus.Info("Temperature collection stopped")
			return ctx.Err()
		case <-ticker.C:
			c.pollOnce(ctx, logrus.ErrorLevel, "Poll failed")
		}
	}
}

// pollOnce runs one poll inside a fresh `collector.poll` span and, when it
// fails, logs failMsg at level inside that span, so the line carries the
// poll's trace_id and span_id.
func (c *Collector) pollOnce(ctx context.Context, level logrus.Level, failMsg string) {
	ctx, span := c.tracer.Start(ctx, "collector.poll")
	defer span.End()

	if err := c.poll(ctx); err != nil {
		logrus.WithContext(ctx).WithError(err).Log(level, failMsg)
	}
}

func (c *Collector) poll(ctx context.Context) error {
	done := c.metrics.Start(telemetry.OpPoll)
	status, err := c.fetchDeviceStatus(ctx)
	done(err)
	if err != nil {
		return fmt.Errorf("failed to fetch device status: %w", err)
	}

	sample := Sample{
		Status:    *status,
		Timestamp: time.Now().UTC(),
		// Capture the poll span's traceparent so downstream (enqueuer ->
		// queue record -> publish -> IoT message) continues THIS trace. The
		// same trace context was injected onto the device-controller request
		// in newStatusRequest, so poll -> device -> queue -> publish share one
		// trace id per reading.
		Traceparent: telemetry.ExtractTraceparent(ctx),
	}

	select {
	case c.samples <- sample:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (c *Collector) fetchDeviceStatus(ctx context.Context) (*wire.V1Status, error) {
	ctx, span := c.tracer.Start(ctx, "collector.fetchDeviceStatus")
	defer span.End()

	req, err := c.newStatusRequest(ctx)
	if err != nil {
		return nil, err
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("failed to make request: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("device returned status %d", resp.StatusCode)
	}

	return decodeGobotStatus(resp.Body)
}

// newStatusRequest builds the outbound get_status GET request and injects the
// active span's W3C trace context into its headers using the globally installed
// propagator (propagation.TraceContext, set by telemetry.Setup). This wires the
// device-controller <- data-pusher hop: the collector is the client, so it
// stamps `traceparent` on the request and the device-controller extracts it to
// continue the same trace rather than starting a detached root.
//
// otelhttp is not a project dependency, so the injection is done manually here
// rather than by wrapping the http.Client transport.
func (c *Collector) newStatusRequest(ctx context.Context) (*http.Request, error) {
	url := fmt.Sprintf("%s/api/robots/MeatGeekBot/commands/get_status", c.deviceURL)

	req, err := http.NewRequestWithContext(ctx, "GET", url, nil)
	if err != nil {
		return nil, fmt.Errorf("failed to create request: %w", err)
	}

	otel.GetTextMapPropagator().Inject(ctx, propagation.HeaderCarrier(req.Header))

	return req, nil
}

// decodeGobotStatus performs the two-step unwrap of the device-controller's
// gobot.io HTTP response. Exposed (lowercase but called by the test reader)
// via DecodeGobotStatus so collector_test.go can verify the unwrap against a
// canned response without spinning up an httptest.Server.
func decodeGobotStatus(r interface{ Read(p []byte) (int, error) }) (*wire.V1Status, error) {
	var env gobotCommandResponse
	if err := json.NewDecoder(r).Decode(&env); err != nil {
		return nil, fmt.Errorf("decode gobot envelope: %w", err)
	}
	if env.Result == "" {
		return nil, fmt.Errorf("gobot envelope missing 'result' field")
	}
	var status wire.V1Status
	if err := json.Unmarshal([]byte(env.Result), &status); err != nil {
		return nil, fmt.Errorf("decode V1Status from result string: %w", err)
	}
	return &status, nil
}

// DecodeGobotStatus is the exported entrypoint to decodeGobotStatus used
// by the package tests; production callers go through fetchDeviceStatus.
func DecodeGobotStatus(r interface{ Read(p []byte) (int, error) }) (*wire.V1Status, error) {
	return decodeGobotStatus(r)
}
