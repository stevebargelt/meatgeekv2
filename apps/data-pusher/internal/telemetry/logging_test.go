package telemetry

import (
	"bytes"
	"context"
	"encoding/json"
	"testing"

	"github.com/sirupsen/logrus"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
)

// newHookedLogger is a JSON logger with TraceHook, writing to buf.
func newHookedLogger(buf *bytes.Buffer) *logrus.Logger {
	l := logrus.New()
	l.SetOutput(buf)
	l.SetFormatter(&logrus.JSONFormatter{})
	l.SetLevel(logrus.DebugLevel)
	l.AddHook(TraceHook{})
	return l
}

func decodeLine(t *testing.T, buf *bytes.Buffer) map[string]any {
	t.Helper()
	var line map[string]any
	if err := json.Unmarshal(buf.Bytes(), &line); err != nil {
		t.Fatalf("log line is not JSON: %v: %q", err, buf.String())
	}
	return line
}

func TestTraceHook_LineInsideSpanCarriesItsIDs(t *testing.T) {
	tp := sdktrace.NewTracerProvider()
	t.Cleanup(func() { _ = tp.Shutdown(context.Background()) })
	ctx, span := tp.Tracer("test").Start(context.Background(), "op")
	defer span.End()

	var buf bytes.Buffer
	newHookedLogger(&buf).WithContext(ctx).Debug("inside")

	line := decodeLine(t, &buf)
	sc := span.SpanContext()
	if line[LogFieldTraceID] != sc.TraceID().String() {
		t.Errorf("trace_id = %v, want %s", line[LogFieldTraceID], sc.TraceID())
	}
	if line[LogFieldSpanID] != sc.SpanID().String() {
		t.Errorf("span_id = %v, want %s", line[LogFieldSpanID], sc.SpanID())
	}
}

func TestTraceHook_LineOutsideSpanHasNoIDs(t *testing.T) {
	for name, entry := range map[string]func(*logrus.Logger) *logrus.Entry{
		"no context":        func(l *logrus.Logger) *logrus.Entry { return logrus.NewEntry(l) },
		"span-less context": func(l *logrus.Logger) *logrus.Entry { return l.WithContext(context.Background()) },
	} {
		t.Run(name, func(t *testing.T) {
			var buf bytes.Buffer
			entry(newHookedLogger(&buf)).Info("outside")
			line := decodeLine(t, &buf)
			for _, k := range []string{LogFieldTraceID, LogFieldSpanID} {
				if v, ok := line[k]; ok {
					t.Errorf("%s = %v on a line outside any span", k, v)
				}
			}
		})
	}
}
