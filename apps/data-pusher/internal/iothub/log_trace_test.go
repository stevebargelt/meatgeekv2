package iothub

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/sirupsen/logrus"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock/clocktest"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/iothub/iothubtest"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry"
)

// TestPublishTelemetry_ConnectLinesCarryThePublishSpanIDs: a publish that has
// to find the hub and connect first logs "hub assigned" and "connected" inside
// the caller's span (the publisher's `publisher.publish`), so both lines carry
// its trace_id and span_id.
func TestPublishTelemetry_ConnectLinesCarryThePublishSpanIDs(t *testing.T) {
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

	broker := iothubtest.NewBroker(t)
	res := &recordingResolver{hubs: []string{"hub-a.azure-devices.net"}}
	c, err := NewX509Client("", "dev-1", deviceCert(t, "dev-1"),
		WithBrokerURL(broker.URL()), WithClock(clocktest.New(time.Unix(1_700_000_000, 0))), WithHubResolver(res.resolve))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()

	tp := sdktrace.NewTracerProvider()
	t.Cleanup(func() { _ = tp.Shutdown(context.Background()) })
	ctx, span := tp.Tracer("t").Start(context.Background(), "publisher.publish")
	if err := c.PublishTelemetry(ctx, []byte(`{}`), nil); err != nil {
		t.Fatalf("publish: %v", err)
	}
	span.End()

	want := map[string]bool{"iothub: hub assigned": false, "iothub: connected": false}
	sc := span.SpanContext()
	lines := bufio.NewScanner(&buf)
	for lines.Scan() {
		var line map[string]any
		if err := json.Unmarshal(lines.Bytes(), &line); err != nil {
			t.Fatalf("line %q is not JSON: %v", lines.Text(), err)
		}
		msg, _ := line["msg"].(string)
		if _, ok := want[msg]; !ok {
			continue
		}
		want[msg] = true
		if got := line[telemetry.LogFieldTraceID]; got != sc.TraceID().String() {
			t.Errorf("%q: trace_id = %v, want the publish span's %s", msg, got, sc.TraceID())
		}
		if got := line[telemetry.LogFieldSpanID]; got != sc.SpanID().String() {
			t.Errorf("%q: span_id = %v, want the publish span's %s", msg, got, sc.SpanID())
		}
	}
	for msg, seen := range want {
		if !seen {
			t.Errorf("no %q line in %q", msg, buf.String())
		}
	}
}
