package main

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"

	"go.opentelemetry.io/otel/trace"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/await"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/collector"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/cooksession"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/iothub"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/outbox"
)

// startOutbox opens a Reading outbox on a fresh directory, as run does, and
// runs it against p. stop ends Run and closes the outbox; the test's cleanup
// also calls it.
func startOutbox(t *testing.T, cooks outbox.Cooks, clk clock.Clock, tracer trace.Tracer, deviceID string, p outbox.Publisher) (ob *outbox.Outbox, stop func()) {
	t.Helper()
	ob, err := outbox.Open(t.TempDir(), outbox.Options{
		Clock:    clk,
		Tracer:   tracer,
		Metrics:  testMetrics(t),
		DeviceID: deviceID,
		Cooks:    cooks,
	})
	if err != nil {
		t.Fatalf("outbox.Open: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		ob.Run(ctx, p)
		close(done)
	}()
	var once sync.Once
	stop = func() {
		once.Do(func() {
			cancel()
			<-done
			_ = ob.Close()
		})
	}
	t.Cleanup(stop)
	return ob, stop
}

// sendSamples hands samples to ob through addReadings, as run's collector
// goroutine does.
func sendSamples(ctx context.Context, ob *outbox.Outbox, samples ...collector.Sample) {
	ch := make(chan collector.Sample, len(samples))
	for _, s := range samples {
		ch <- s
	}
	close(ch)
	addReadings(ctx, ch, ob)
}

// noCook is a cook source with no Cook Active.
type noCook struct{}

func (noCook) Snapshot() cooksession.Session { return cooksession.Session{} }

// signalingClient is a MockClient that signals after each publish, so a test
// waits for the outbox's call instead of polling for it.
type signalingClient struct {
	*iothub.MockClient
	await.Signal
}

func newSignalingClient() *signalingClient {
	return &signalingClient{MockClient: iothub.NewMockClient()}
}

func (c *signalingClient) PublishTelemetry(ctx context.Context, payload []byte, properties map[string]string) error {
	err := c.MockClient.PublishTelemetry(ctx, payload, properties)
	c.Notify()
	return err
}

// waitPublishes waits until c has published n messages and returns them.
func waitPublishes(t *testing.T, c *signalingClient, n int) []iothub.MockPublishCall {
	t.Helper()
	await.Until(t, "the outbox to publish", func() bool { return len(c.Calls()) >= n },
		func() any { return len(c.Calls()) }, c)
	return c.Calls()
}

// logLinesWithMsg returns the JSON log lines in logs whose msg is msg.
func logLinesWithMsg(t *testing.T, logs string, msg string) []map[string]any {
	t.Helper()
	var lines []map[string]any
	for _, l := range strings.Split(strings.TrimSpace(logs), "\n") {
		var m map[string]any
		if err := json.Unmarshal([]byte(l), &m); err != nil {
			t.Fatalf("log line is not JSON: %q", l)
		}
		if m["msg"] == msg {
			lines = append(lines, m)
		}
	}
	return lines
}
