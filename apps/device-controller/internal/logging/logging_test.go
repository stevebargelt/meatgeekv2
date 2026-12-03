package logging

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"log/slog"
	"math"
	"testing"
	"time"

	sdktrace "go.opentelemetry.io/otel/sdk/trace"
)

func decode(t *testing.T, buf *bytes.Buffer) map[string]any {
	t.Helper()
	var line map[string]any
	if err := json.Unmarshal(buf.Bytes(), &line); err != nil {
		t.Fatalf("not one JSON line: %q: %v", buf.String(), err)
	}
	return line
}

func TestLogger_LineInsideSpanCarriesItsIDs(t *testing.T) {
	tp := sdktrace.NewTracerProvider()
	t.Cleanup(func() { _ = tp.Shutdown(context.Background()) })
	ctx, span := tp.Tracer("t").Start(context.Background(), "op")
	defer span.End()

	var buf bytes.Buffer
	NewLogger(&buf, slog.LevelDebug).With("port", 2).InfoContext(ctx, "inside")

	line := decode(t, &buf)
	sc := span.SpanContext()
	if line[TraceIDKey] != sc.TraceID().String() {
		t.Errorf("trace_id = %v, want %s", line[TraceIDKey], sc.TraceID())
	}
	if line[SpanIDKey] != sc.SpanID().String() {
		t.Errorf("span_id = %v, want %s", line[SpanIDKey], sc.SpanID())
	}
	if line["port"] != float64(2) {
		t.Errorf("port = %v: a With field was lost", line["port"])
	}
}

func TestLogger_LineOutsideSpanHasNoIDs(t *testing.T) {
	var buf bytes.Buffer
	NewLogger(&buf, slog.LevelDebug).InfoContext(context.Background(), "outside")
	line := decode(t, &buf)
	for _, k := range []string{TraceIDKey, SpanIDKey} {
		if v, ok := line[k]; ok {
			t.Errorf("%s = %v on a line outside any span", k, v)
		}
	}
}

// The shape data-pusher's logrus JSON has: time (RFC 3339), level in lower
// case with "warning" for Warn, msg.
func TestLogger_ShapeMatchesDataPusher(t *testing.T) {
	for level, want := range map[slog.Level]string{
		slog.LevelDebug: "debug", slog.LevelInfo: "info", slog.LevelWarn: "warning", slog.LevelError: "error",
	} {
		var buf bytes.Buffer
		NewLogger(&buf, slog.LevelDebug).Log(context.Background(), level, "m")
		line := decode(t, &buf)
		if line["level"] != want {
			t.Errorf("level %v written as %v, want %q", level, line["level"], want)
		}
		if line["msg"] != "m" {
			t.Errorf("msg = %v", line["msg"])
		}
		ts, _ := line["time"].(string)
		if parsed, err := time.Parse(time.RFC3339, ts); err != nil || parsed.Format(time.RFC3339) != ts {
			t.Errorf("time = %q, want RFC 3339 with whole seconds (logrus's TimestampFormat)", ts)
		}
	}
}

// An error goes under "error", the key data-pusher's WithError writes.
func TestErr_IsLoggedUnderDataPushersKey(t *testing.T) {
	var buf bytes.Buffer
	NewLogger(&buf, slog.LevelInfo).Error("m", Err(errors.New("adc busy")))
	line := decode(t, &buf)
	if line["error"] != "adc busy" {
		t.Errorf("line = %v, want error %q", line, "adc busy")
	}
}

func TestSetup_StandardLogGoesThroughTheJSONLogger(t *testing.T) {
	prevDefault := slog.Default()
	prevFlags, prevOut := log.Flags(), log.Writer()
	t.Cleanup(func() {
		slog.SetDefault(prevDefault)
		log.SetFlags(prevFlags)
		log.SetOutput(prevOut)
	})

	var buf bytes.Buffer
	Setup(&buf)
	log.Printf("from gobot")

	line := decode(t, &buf)
	if line["msg"] != "from gobot" || line["level"] != "info" {
		t.Errorf("line = %v, want an info line with msg %q", line, "from gobot")
	}
}

func TestNumber_NoReadingIsNull(t *testing.T) {
	var buf bytes.Buffer
	NewLogger(&buf, slog.LevelInfo).Info("temps",
		Number("smoker", 225.5), Number("food1", math.NaN()), Number("food2", math.Inf(1)))
	line := decode(t, &buf)
	if line["smoker"] != 225.5 {
		t.Errorf("smoker = %v, want 225.5", line["smoker"])
	}
	for _, k := range []string{"food1", "food2"} {
		v, ok := line[k]
		if !ok || v != nil {
			t.Errorf("%s = %v (present %v), want null", k, v, ok)
		}
	}
}
