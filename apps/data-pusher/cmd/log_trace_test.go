package main

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/await"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/collector"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/cooksession"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/iothub"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/queue"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/wire"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/propagation"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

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

// recordingTracer is a real SDK tracer that keeps every ended span, with the
// W3C propagator SetupTracing installs (restored when the test ends).
func recordingTracer(t *testing.T) (*tracetest.SpanRecorder, *sdktrace.TracerProvider) {
	t.Helper()
	prev := otel.GetTextMapPropagator()
	otel.SetTextMapPropagator(propagation.TraceContext{})
	t.Cleanup(func() { otel.SetTextMapPropagator(prev) })
	rec := tracetest.NewSpanRecorder()
	tp := sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(rec))
	t.Cleanup(func() { _ = tp.Shutdown(context.Background()) })
	return rec, tp
}

// spanIDOf is the 16-hex parent-id field of a W3C traceparent.
func spanIDOf(traceparent string) string {
	if len(traceparent) < 52 {
		return ""
	}
	return traceparent[36:52]
}

// TestEnqueuer_LinesInsideTheReadingSpanCarryItsIDs runs a reading with an
// out-of-range probe through the real enqueuer, as the service logs (JSON,
// setupLogging): the out_of_range line is written inside the reading's
// `reading.enqueue` span and carries that span's trace_id and span_id, which
// is the poll's trace.
func TestEnqueuer_LinesInsideTheReadingSpanCarryItsIDs(t *testing.T) {
	logs := captureLogs(t)
	spans, tp := recordingTracer(t)
	sess, err := cooksession.Open(filepath.Join(t.TempDir(), "cook.json"))
	if err != nil {
		t.Fatal(err)
	}
	q, err := queue.Open(t.TempDir(), queue.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer q.Close()

	const pollTraceID = "0af7651916cd43dd8448eb211c80319c"
	samples := make(chan collector.Sample, 1)
	samples <- collector.Sample{
		Timestamp:   time.Date(2026, 12, 2, 15, 4, 6, 0, time.UTC),
		Traceparent: "00-" + pollTraceID + "-b7ad6b7169203331-01",
		Status: wire.V1Status{SmokerID: "meatgeek3", Temps: wire.V1Temps{
			SmokerTemp: f64(225), Food3Temp: f64(2409.9),
		}},
	}
	close(samples)
	runEnqueuer(context.Background(), samples, sess, q, "meatgeek3", tp.Tracer("t"))

	ended := spans.Ended()
	if len(ended) != 1 || ended[0].Name() != "reading.enqueue" {
		t.Fatalf("spans = %v, want one reading.enqueue", ended)
	}
	lines := logLinesWithMsg(t, logs.String(), "out_of_range")
	if len(lines) != 1 {
		t.Fatalf("out_of_range lines = %d, want 1; logs:\n%s", len(lines), logs.String())
	}
	if got := lines[0][telemetry.LogFieldTraceID]; got != pollTraceID {
		t.Errorf("trace_id = %v, want the poll's trace %s", got, pollTraceID)
	}
	if got, want := lines[0][telemetry.LogFieldSpanID], ended[0].SpanContext().SpanID().String(); got != want {
		t.Errorf("span_id = %v, want reading.enqueue's %s", got, want)
	}
}

// failingClient fails every publish and signals after each.
type failingClient struct {
	*iothub.MockClient
	await.Signal
}

func (c *failingClient) PublishTelemetry(ctx context.Context, payload []byte, properties map[string]string) error {
	_ = c.MockClient.PublishTelemetry(ctx, payload, properties)
	c.Notify()
	return errors.New("hub unreachable")
}

// TestPublisher_FailureLineCarriesThePublishSpanIDs: when IoT Hub refuses a
// reading, the publisher's warning is logged inside the `publisher.publish`
// span, so it carries the reading's trace id and the span id the message's
// traceparent names.
func TestPublisher_FailureLineCarriesThePublishSpanIDs(t *testing.T) {
	logs := captureLogs(t)
	_, tp := recordingTracer(t)
	q, err := queue.Open(t.TempDir(), queue.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer q.Close()

	readingTraceID, traceparent := startReadingTrace(t, tp.Tracer("t"))
	rec := queueRecord{
		Timestamp:   time.Date(2026, 12, 2, 15, 4, 6, 0, time.UTC),
		Seq:         q.NextSeq(),
		Traceparent: traceparent,
		Payload:     mustReading(t, ""),
	}
	recBytes, err := json.Marshal(rec)
	if err != nil {
		t.Fatal(err)
	}
	if err := q.Enqueue(recBytes); err != nil {
		t.Fatal(err)
	}

	client := &failingClient{MockClient: iothub.NewMockClient()}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		runPublisher(ctx, q, client, "meatgeek3", tp.Tracer("t"), testMetrics(t))
		close(done)
	}()
	await.Until(t, "the publisher to try the record", func() bool { return len(client.Calls()) >= 1 },
		func() any { return client.Calls() }, client)
	cancel()
	<-done

	lines := logLinesWithMsg(t, logs.String(), "publisher: PublishTelemetry failed, will retry")
	if len(lines) == 0 {
		t.Fatalf("no publish failure line; logs:\n%s", logs.String())
	}
	publishTraceparent := client.Calls()[0].Properties["traceparent"]
	if got := lines[0][telemetry.LogFieldTraceID]; got != readingTraceID {
		t.Errorf("trace_id = %v, want the reading's %s", got, readingTraceID)
	}
	if got, want := lines[0][telemetry.LogFieldSpanID], spanIDOf(publishTraceparent); got != want || want == "" {
		t.Errorf("span_id = %v, want publisher.publish's %q (from the message's traceparent %q)", got, want, publishTraceparent)
	}
}
