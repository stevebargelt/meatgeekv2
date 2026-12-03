package collector

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/sirupsen/logrus"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry"
)

// TestPollOnce_FailureLineCarriesThePollSpanIDs: when device-controller
// answers 500, the "Poll failed" line is logged inside the `collector.poll`
// span and carries its trace_id and span_id.
func TestPollOnce_FailureLineCarriesThePollSpanIDs(t *testing.T) {
	var buf bytes.Buffer
	std := logrus.StandardLogger()
	out, level, formatter := std.Out, std.GetLevel(), std.Formatter
	hooks := std.ReplaceHooks(make(logrus.LevelHooks))
	std.SetOutput(&buf)
	std.SetLevel(logrus.InfoLevel)
	std.SetFormatter(&logrus.JSONFormatter{})
	std.AddHook(telemetry.TraceHook{})
	t.Cleanup(func() {
		std.SetOutput(out)
		std.SetLevel(level)
		std.SetFormatter(formatter)
		std.ReplaceHooks(hooks)
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	t.Cleanup(srv.Close)

	spans := tracetest.NewSpanRecorder()
	tp := sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(spans))
	t.Cleanup(func() { _ = tp.Shutdown(context.Background()) })

	c, err := New(srv.URL, time.Hour, tp.Tracer("t"), testMetrics(t))
	if err != nil {
		t.Fatal(err)
	}
	c.pollOnce(context.Background(), logrus.ErrorLevel, "Poll failed")

	var poll sdktrace.ReadOnlySpan
	for _, s := range spans.Ended() {
		if s.Name() == "collector.poll" {
			poll = s
		}
	}
	if poll == nil {
		t.Fatalf("no collector.poll span among %v", spans.Ended())
	}
	var line map[string]any
	if err := json.Unmarshal(buf.Bytes(), &line); err != nil {
		t.Fatalf("want one JSON line, got %q: %v", buf.String(), err)
	}
	if line["msg"] != "Poll failed" || line["level"] != "error" {
		t.Fatalf("line = %v, want an error-level \"Poll failed\"", line)
	}
	if got, want := line[telemetry.LogFieldTraceID], poll.SpanContext().TraceID().String(); got != want {
		t.Errorf("trace_id = %v, want collector.poll's %s", got, want)
	}
	if got, want := line[telemetry.LogFieldSpanID], poll.SpanContext().SpanID().String(); got != want {
		t.Errorf("span_id = %v, want collector.poll's %s", got, want)
	}
}

// TestStart_InitialPollFailureIsAWarning: the first poll's failure is logged
// as a warning ("Initial poll failed"), not as the ticker's "Poll failed"
// error. ctx is already done, so Start polls once and returns.
func TestStart_InitialPollFailureIsAWarning(t *testing.T) {
	var buf bytes.Buffer
	std := logrus.StandardLogger()
	out, level, formatter := std.Out, std.GetLevel(), std.Formatter
	std.SetOutput(&buf)
	std.SetLevel(logrus.InfoLevel)
	std.SetFormatter(&logrus.JSONFormatter{})
	t.Cleanup(func() {
		std.SetOutput(out)
		std.SetLevel(level)
		std.SetFormatter(formatter)
	})

	tp := sdktrace.NewTracerProvider()
	t.Cleanup(func() { _ = tp.Shutdown(context.Background()) })
	c, err := New("http://127.0.0.1:1", time.Hour, tp.Tracer("t"), testMetrics(t))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := c.Start(ctx); err == nil {
		t.Fatal("Start returned nil with ctx done")
	}

	dec := json.NewDecoder(&buf)
	for {
		var line map[string]any
		if err := dec.Decode(&line); err != nil {
			t.Fatalf("no \"Initial poll failed\" line in %q (%v)", buf.String(), err)
		}
		if line["msg"] == "Initial poll failed" {
			if line["level"] != "warning" {
				t.Errorf("level = %v, want warning", line["level"])
			}
			return
		}
	}
}
