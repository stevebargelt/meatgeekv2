package deviceapi

import (
	"context"
	"encoding/json"
	"log"
	"log/slog"
	"strings"
	"sync"
	"testing"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/propagation"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"gobot.io/x/gobot/v2"

	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/logging"
)

// lockedBuffer is written by the server's goroutine and read by the test.
type lockedBuffer struct {
	mu sync.Mutex
	b  strings.Builder
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// TestRequestLines_CarryTheRequestSpanIDs serves the real API as main wires it
// (a Tracer, Debug on, the JSON logger as default) and sends the data-pusher's
// poll to a command that panics. The request line and the recovered-panic line
// are both logged inside the request's server span: each carries the pusher's
// trace id and that span's id.
func TestRequestLines_CarryTheRequestSpanIDs(t *testing.T) {
	logs := &lockedBuffer{}
	prevLogger, prevProp := slog.Default(), otel.GetTextMapPropagator()
	// slog.SetDefault also points the standard log at this logger; restoring
	// the old default does not undo that, so restore log's output and flags too.
	prevFlags, prevOut := log.Flags(), log.Writer()
	slog.SetDefault(logging.NewLogger(logs, slog.LevelInfo))
	otel.SetTextMapPropagator(propagation.TraceContext{})
	t.Cleanup(func() {
		slog.SetDefault(prevLogger)
		log.SetFlags(prevFlags)
		log.SetOutput(prevOut)
		otel.SetTextMapPropagator(prevProp)
	})

	spans := tracetest.NewSpanRecorder()
	tp := sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(spans))
	t.Cleanup(func() { _ = tp.Shutdown(context.Background()) })

	manager := gobot.NewManager()
	robot := NewRobot(fixedSource{}, ignoreUnit, nil, nil, nil)
	robot.AddCommand("explode", func(map[string]interface{}) interface{} {
		panic("probe on fire")
	})
	manager.AddRobot(robot)
	srv := serve(t, NewHandler(manager, Config{Tracer: tp.Tracer("t"), Debug: true}))

	code, body, hdr := do(t, srv, pusherRequest(t, srv.URL, "/api/robots/MeatGeekBot/commands/explode"))
	assert500(t, code, body, hdr)

	ended := spans.Ended()
	if len(ended) != 1 {
		t.Fatalf("spans = %d, want the request's one", len(ended))
	}
	sc := ended[0].SpanContext()
	const pusherTraceID = "0af7651916cd43dd8448eb211c80319c" // pusherRequest's
	if got := sc.TraceID().String(); got != pusherTraceID {
		t.Fatalf("request span trace %s, want the pusher's %s", got, pusherTraceID)
	}

	byMsg := map[string]map[string]any{}
	for _, l := range strings.Split(strings.TrimSpace(logs.String()), "\n") {
		var m map[string]any
		if err := json.Unmarshal([]byte(l), &m); err != nil {
			t.Fatalf("log line is not JSON: %q", l)
		}
		byMsg[m["msg"].(string)] = m
	}
	for _, msg := range []string{"deviceapi: request", "deviceapi: recovered panic"} {
		line, ok := byMsg[msg]
		if !ok {
			t.Errorf("no %q line; logs:\n%s", msg, logs.String())
			continue
		}
		if line[logging.TraceIDKey] != pusherTraceID {
			t.Errorf("%q trace_id = %v, want %s", msg, line[logging.TraceIDKey], pusherTraceID)
		}
		if line[logging.SpanIDKey] != sc.SpanID().String() {
			t.Errorf("%q span_id = %v, want the request span's %s", msg, line[logging.SpanIDKey], sc.SpanID())
		}
	}
	if p := byMsg["deviceapi: recovered panic"]; p != nil && p["panic"] != "probe on fire" {
		t.Errorf("panic = %v, want the panic value", p["panic"])
	}
}
