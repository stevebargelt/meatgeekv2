package outbox_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sirupsen/logrus"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/propagation"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/await"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock/clocktest"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/cooksession"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/iothub"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/outbox"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/publish"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/queue"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry/telemetrytest"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/wire"
)

const deviceID = "meatgeek3"

// The defaults Options leaves to Open.
const (
	retryDelay     = 2 * time.Second
	publishTimeout = 30 * time.Second
)

var t0 = time.Date(2026, 12, 8, 15, 4, 6, 0, time.UTC)

// The W3C propagator SetupTracing installs: traceparents round-trip.
func TestMain(m *testing.M) {
	otel.SetTextMapPropagator(propagation.TraceContext{})
	os.Exit(m.Run())
}

func ptr[T any](v T) *T { return &v }

// --- fakes -----------------------------------------------------------------

// cooks hands out a scripted Session per Snapshot call (the last repeats) and
// counts the calls.
type cooks struct {
	mu       sync.Mutex
	sessions []cooksession.Session
	calls    int
}

func (c *cooks) Snapshot() cooksession.Session {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.calls++
	if len(c.sessions) == 0 {
		return cooksession.Session{}
	}
	i := min(c.calls, len(c.sessions)) - 1
	return c.sessions[i]
}

// publisher records every publish (as iothub.MockClient does), signals after
// each, and refuses the first `refuse` of them. With block set, it waits for
// its ctx to end and returns ctx.Err(). With release set, it waits for
// release to close and then returns ctx.Err(): nil unless its ctx ended
// meanwhile, as the IoT Hub client abandons a send whose ctx is cancelled.
type publisher struct {
	await.Signal
	mock    *iothub.MockClient
	mu      sync.Mutex
	refuse  int
	block   bool
	release chan struct{}
	errs    []error
}

func newPublisher() *publisher { return &publisher{mock: iothub.NewMockClient()} }

func (p *publisher) PublishTelemetry(ctx context.Context, payload []byte, props map[string]string) error {
	_ = p.mock.PublishTelemetry(ctx, payload, props)
	p.Notify()
	var err error
	p.mu.Lock()
	block := p.block
	if p.refuse > 0 {
		p.refuse--
		err = errors.New("hub refused")
	}
	p.mu.Unlock()
	if block {
		<-ctx.Done()
		err = ctx.Err()
	}
	if p.release != nil {
		<-p.release
		err = ctx.Err()
	}
	p.mu.Lock()
	p.errs = append(p.errs, err)
	p.mu.Unlock()
	p.Notify()
	return err
}

func (p *publisher) calls() []iothub.MockPublishCall { return p.mock.Calls() }

func (p *publisher) results() []error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]error(nil), p.errs...)
}

// spans records every ended span and signals after each.
type spans struct {
	*tracetest.SpanRecorder
	await.Signal
}

func (s *spans) OnEnd(span sdktrace.ReadOnlySpan) {
	s.SpanRecorder.OnEnd(span)
	s.Notify()
}

func (s *spans) named(name string) []sdktrace.ReadOnlySpan {
	var out []sdktrace.ReadOnlySpan
	for _, sp := range s.Ended() {
		if sp.Name() == name {
			out = append(out, sp)
		}
	}
	return out
}

func attr(sp sdktrace.ReadOnlySpan, key attribute.Key) string {
	for _, kv := range sp.Attributes() {
		if kv.Key == key {
			return kv.Value.Emit()
		}
	}
	return "<absent>"
}

// syncBuffer is a goroutine-safe log sink.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

// lines returns the JSON log lines whose msg is msg.
func (b *syncBuffer) lines(t *testing.T, msg string) []map[string]any {
	t.Helper()
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []map[string]any
	for _, l := range strings.Split(strings.TrimSpace(b.buf.String()), "\n") {
		if l == "" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(l), &m); err != nil {
			t.Fatalf("log line is not JSON: %q", l)
		}
		if m["msg"] == msg {
			out = append(out, m)
		}
	}
	return out
}

// --- harness ---------------------------------------------------------------

type harness struct {
	t       *testing.T
	dir     string
	clk     *clocktest.Fake
	spans   *spans
	metrics *telemetrytest.Reader
	cooks   *cooks
	logs    *syncBuffer
	opts    outbox.Options
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	h := &harness{
		t:       t,
		dir:     filepath.Join(t.TempDir(), "queue"),
		clk:     clocktest.New(t0),
		spans:   &spans{SpanRecorder: tracetest.NewSpanRecorder()},
		metrics: telemetrytest.New(t),
		cooks:   &cooks{},
		logs:    &syncBuffer{},
	}
	tp := sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(h.spans))
	t.Cleanup(func() { _ = tp.Shutdown(context.Background()) })
	h.opts = outbox.Options{
		Clock:    h.clk,
		Tracer:   tp.Tracer("outbox-test"),
		Metrics:  h.metrics.Metrics(deviceID, h.clk),
		DeviceID: deviceID,
		Cooks:    h.cooks,
	}

	std := logrus.StandardLogger()
	out, level, formatter := std.Out, std.GetLevel(), std.Formatter
	hooks := std.ReplaceHooks(logrus.LevelHooks{})
	std.SetFormatter(&logrus.JSONFormatter{})
	std.SetLevel(logrus.DebugLevel)
	std.AddHook(telemetry.TraceHook{})
	std.SetOutput(h.logs)
	t.Cleanup(func() {
		std.SetOutput(out)
		std.SetLevel(level)
		std.SetFormatter(formatter)
		std.ReplaceHooks(hooks)
	})
	return h
}

// open opens the outbox on h.dir and closes it when the test ends.
func (h *harness) open() *outbox.Outbox {
	h.t.Helper()
	o, err := outbox.Open(h.dir, h.opts)
	if err != nil {
		h.t.Fatalf("Open: %v", err)
	}
	h.t.Cleanup(func() { _ = o.Close() })
	return o
}

// run starts o.Run(p) and returns a stop that ends it and waits for it to
// return. The test's cleanup also stops it, before the outbox closes.
func (h *harness) run(o *outbox.Outbox, p outbox.Publisher) (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		o.Run(ctx, p)
		close(done)
	}()
	var once sync.Once
	stop = func() { once.Do(func() { cancel(); <-done }) }
	h.t.Cleanup(stop)
	return stop
}

func (h *harness) add(o *outbox.Outbox, r outbox.Reading) {
	h.t.Helper()
	if err := o.Add(context.Background(), r); err != nil {
		h.t.Fatalf("Add: %v", err)
	}
}

func reading(at time.Time, smoker float64) outbox.Reading {
	return outbox.Reading{
		TakenAt: at,
		Status:  wire.V1Status{SmokerID: deviceID, Temps: wire.V1Temps{SmokerTemp: ptr(smoker)}},
	}
}

func waitCalls(t *testing.T, p *publisher, n int) []iothub.MockPublishCall {
	t.Helper()
	await.Until(t, "publishes", func() bool { return len(p.calls()) >= n },
		func() any { return len(p.calls()) }, p)
	return p.calls()
}

func waitPending(t *testing.T, clk *clocktest.Fake, want ...time.Duration) {
	t.Helper()
	await.Until(t, "the fake clock's pending timers", func() bool { return slices.Equal(clk.Pending(), want) },
		func() any { return clk.Pending() }, clk)
}

func waitSpans(t *testing.T, s *spans, name string, n int) []sdktrace.ReadOnlySpan {
	t.Helper()
	await.Until(t, n2s(name), func() bool { return len(s.named(name)) >= n },
		func() any { return len(s.named(name)) }, s)
	return s.named(name)
}

func n2s(name string) string { return "ended " + name + " spans" }

type body struct {
	CookID     *string  `json:"cookId"`
	SmokerTemp *float64 `json:"smokerTemp"`
}

func decode(t *testing.T, payload []byte) body {
	t.Helper()
	var b body
	if err := json.Unmarshal(payload, &b); err != nil {
		t.Fatalf("payload is not a TemperatureReading: %s", payload)
	}
	return b
}

// noAckFailures fails when an acknowledgement was logged as failed. Call it
// after a later publish: the earlier records' Acks have then happened.
func noAckFailures(t *testing.T, h *harness) {
	t.Helper()
	for _, msg := range []string{"publisher: Ack failed", "publisher: Ack after skip failed"} {
		if got := h.logs.lines(t, msg); len(got) != 0 {
			t.Errorf("%q lines = %v, want none", msg, got)
		}
	}
}

// --- Cook stamping ---------------------------------------------------------

// A Reading added while a Cook is Active is published with its cookId and
// correlation.id, both from ONE snapshot: the fake hands out a different
// Session on each call, so a second call would mix them.
func TestAdd_StampsTheActiveCookFromOneSnapshot(t *testing.T) {
	h := newHarness(t)
	h.cooks.sessions = []cooksession.Session{
		{CookID: ptr("cook-1"), CorrelationID: ptr("corr-1")},
		{CookID: ptr("cook-2"), CorrelationID: ptr("corr-2")},
	}
	o := h.open()
	p := newPublisher()
	h.run(o, p)

	r := reading(t0, 225)
	h.add(o, r)
	call := waitCalls(t, p, 1)[0]

	if h.cooks.calls != 1 {
		t.Errorf("Snapshot calls = %d, want 1", h.cooks.calls)
	}
	if got := decode(t, call.Payload).CookID; got == nil || *got != "cook-1" {
		t.Errorf("cookId = %v, want cook-1", got)
	}
	want, err := publish.ReadingPayload(r.Status, r.TakenAt, ptr("cook-1"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(call.Payload, want) {
		t.Errorf("payload = %s, want publish.ReadingPayload's %s", call.Payload, want)
	}
	if got := call.Properties[iothub.CorrelationIDPropertyName]; got != "corr-1" {
		t.Errorf("correlation.id = %q, want corr-1", got)
	}
	if got, want := call.Properties[iothub.MessageIDPropertyName], publish.MessageID(deviceID, t0, 1); got != want {
		t.Errorf("messageId = %q, want %q", got, want)
	}
	if got := call.Properties[iothub.ContentTypePropertyName]; got != iothub.ContentTypeJSON {
		t.Errorf("content type = %q, want %q", got, iothub.ContentTypeJSON)
	}

	enq := waitSpans(t, h.spans, "reading.enqueue", 1)[0]
	pub := waitSpans(t, h.spans, "publisher.publish", 1)[0]
	for _, c := range []struct {
		span          sdktrace.ReadOnlySpan
		path          string
		cook, corr    string
		device        string
		wantComponent string
	}{
		{enq, "reading-enqueue", "cook-1", "corr-1", deviceID, "data-pusher"},
		{pub, "queue-publish", "cook-1", "corr-1", deviceID, "data-pusher"},
	} {
		if got := attr(c.span, telemetry.DimProcessingPath); got != c.path {
			t.Errorf("%s processing.path = %q, want %q", c.span.Name(), got, c.path)
		}
		if got := attr(c.span, telemetry.DimCookID); got != c.cook {
			t.Errorf("%s cook.id = %q, want %q", c.span.Name(), got, c.cook)
		}
		if got := attr(c.span, telemetry.DimCorrelationID); got != c.corr {
			t.Errorf("%s correlation.id = %q, want %q", c.span.Name(), got, c.corr)
		}
		if got := attr(c.span, telemetry.DimDeviceID); got != c.device {
			t.Errorf("%s device.id = %q, want %q", c.span.Name(), got, c.device)
		}
		if got := attr(c.span, telemetry.DimComponent); got != c.wantComponent {
			t.Errorf("%s component = %q, want %q", c.span.Name(), got, c.wantComponent)
		}
	}
	// The message's traceparent is the publish span's, in the Reading's trace.
	if got, want := call.Properties[telemetry.TraceParentKey], "00-"+pub.SpanContext().TraceID().String()+"-"+pub.SpanContext().SpanID().String()+"-01"; got != want {
		t.Errorf("traceparent = %q, want the publish span's %q", got, want)
	}
	if pub.Parent().SpanID() != enq.SpanContext().SpanID() {
		t.Errorf("publish span's parent = %s, want reading.enqueue %s", pub.Parent().SpanID(), enq.SpanContext().SpanID())
	}
	await.Until(t, "one successful publish counted", func() bool { return h.metrics.Count(telemetry.OpPublish, telemetry.OutcomeSuccess) == 1 },
		func() any { return h.metrics.Operations() }, h.metrics)
	// Run acknowledges a record before it publishes the next.
	h.add(o, reading(t0.Add(time.Second), 226))
	waitCalls(t, p, 2)
	noAckFailures(t, h)
}

// A Reading added with no Cook is published with cookId null and no
// correlation.id property.
func TestAdd_NoCookPublishesANullCookID(t *testing.T) {
	h := newHarness(t)
	o := h.open()
	p := newPublisher()
	h.run(o, p)

	h.add(o, reading(t0, 225))
	call := waitCalls(t, p, 1)[0]

	if got := decode(t, call.Payload).CookID; got != nil {
		t.Errorf("cookId = %q, want null", *got)
	}
	if got, ok := call.Properties[iothub.CorrelationIDPropertyName]; ok {
		t.Errorf("correlation.id = %q, want absent", got)
	}
	pub := waitSpans(t, h.spans, "publisher.publish", 1)[0]
	if got := attr(pub, telemetry.DimCookID); got != "" {
		t.Errorf("publish cook.id = %q, want empty", got)
	}
}

// --- Retry -----------------------------------------------------------------

// A refused publish is not acknowledged; once the fake clock passes the retry
// delay the same record is retried and published once. Nothing is lost or
// duplicated.
func TestRun_RetriesARefusedPublishAfterTheRetryDelay(t *testing.T) {
	h := newHarness(t)
	o := h.open()
	p := newPublisher()
	p.refuse = 1
	h.run(o, p)

	h.add(o, reading(t0, 225))
	waitCalls(t, p, 1)
	waitPending(t, h.clk, retryDelay)
	if got := o.State().Depth; got != 1 {
		t.Fatalf("depth after a refused publish = %d, want 1 (not acknowledged)", got)
	}
	refusal := h.logs.lines(t, "publisher: PublishTelemetry failed, will retry")
	if len(refusal) != 1 || refusal[0]["messageId"] != publish.MessageID(deviceID, t0, 1) {
		t.Fatalf("refusal lines = %v, want one naming the message id", refusal)
	}
	// The line is logged inside the refused publisher.publish span, the span
	// the message's traceparent names.
	refused := waitSpans(t, h.spans, "publisher.publish", 1)[0]
	if got, want := refusal[0][telemetry.LogFieldTraceID], refused.SpanContext().TraceID().String(); got != want {
		t.Errorf("refusal trace_id = %v, want the publish span's %s", got, want)
	}
	if got, want := refusal[0][telemetry.LogFieldSpanID], refused.SpanContext().SpanID().String(); got != want {
		t.Errorf("refusal span_id = %v, want the publish span's %s", got, want)
	}
	if got := p.calls()[0].Properties[telemetry.TraceParentKey]; !strings.Contains(got, "-"+refused.SpanContext().SpanID().String()+"-") {
		t.Errorf("refused message's traceparent = %q, want it to name the publish span %s", got, refused.SpanContext().SpanID())
	}

	h.clk.Advance(retryDelay - time.Nanosecond)
	if got := len(p.calls()); got != 1 {
		t.Fatalf("publishes before the retry delay = %d, want 1", got)
	}
	h.clk.Advance(time.Nanosecond)
	waitCalls(t, p, 2)

	// The next Reading is the next message: the first was acknowledged once
	// and not published again.
	h.add(o, reading(t0.Add(time.Second), 226))
	calls := waitCalls(t, p, 3)
	ids := []string{}
	for _, c := range calls {
		ids = append(ids, c.Properties[iothub.MessageIDPropertyName])
	}
	want := []string{
		publish.MessageID(deviceID, t0, 1),
		publish.MessageID(deviceID, t0, 1),
		publish.MessageID(deviceID, t0.Add(time.Second), 2),
	}
	if !reflect.DeepEqual(ids, want) {
		t.Errorf("message ids = %v, want %v", ids, want)
	}
	await.Until(t, "publishes counted", func() bool {
		return h.metrics.Count(telemetry.OpPublish, telemetry.OutcomeError) == 1 &&
			h.metrics.Count(telemetry.OpPublish, telemetry.OutcomeSuccess) == 2
	}, func() any { return h.metrics.Operations() }, h.metrics)
}

// Options.RetryDelay and Options.PublishTimeout replace the defaults.
func TestRun_UsesTheConfiguredRetryDelayAndTimeout(t *testing.T) {
	h := newHarness(t)
	h.opts.RetryDelay = 5 * time.Second
	h.opts.PublishTimeout = 7 * time.Second
	o := h.open()
	p := newPublisher()
	p.block = true
	h.run(o, p)

	h.add(o, reading(t0, 225))
	waitPending(t, h.clk, 7*time.Second)
	h.clk.Advance(7 * time.Second)
	waitPending(t, h.clk, 5*time.Second)
}

// --- Waking ----------------------------------------------------------------

// Add wakes an idle Run with no clock advance: Run sets no idle timer.
func TestAdd_WakesRunWithNoClockAdvance(t *testing.T) {
	h := newHarness(t)
	o := h.open()
	p := newPublisher()
	h.run(o, p)

	h.add(o, reading(t0, 225))
	waitCalls(t, p, 1)
	// The publish timeout's timer is stopped, and an idle Run sets none: an
	// idle poll would leave a timer pending on the fake clock.
	waitPending(t, h.clk)
	h.add(o, reading(t0.Add(time.Second), 226))
	h.add(o, reading(t0.Add(2*time.Second), 227))
	waitCalls(t, p, 3)
}

// Readings on disk at Open are published on Run's first look, in the order
// they were added, across a Close and a reopen; the publish span continues
// each Reading's trace after the reopen.
func TestRun_PublishesInOrderAcrossAReopen(t *testing.T) {
	h := newHarness(t)
	const pollTrace = "0af7651916cd43dd8448eb211c80319c"
	first := reading(t0, 221)
	first.Traceparent = "00-" + pollTrace + "-b7ad6b7169203331-01"

	o := h.open()
	h.add(o, first)
	h.add(o, reading(t0.Add(time.Second), 222))
	if err := o.Close(); err != nil {
		t.Fatal(err)
	}

	o = h.open()
	h.add(o, reading(t0.Add(2*time.Second), 223))
	p := newPublisher()
	h.run(o, p)
	calls := waitCalls(t, p, 3)

	var temps []float64
	var ids []string
	for _, c := range calls {
		temps = append(temps, *decode(t, c.Payload).SmokerTemp)
		ids = append(ids, c.Properties[iothub.MessageIDPropertyName])
	}
	if want := []float64{221, 222, 223}; !reflect.DeepEqual(temps, want) {
		t.Errorf("published smoker temps = %v, want %v", temps, want)
	}
	if want := []string{
		publish.MessageID(deviceID, t0, 1),
		publish.MessageID(deviceID, t0.Add(time.Second), 2),
		publish.MessageID(deviceID, t0.Add(2*time.Second), 3),
	}; !reflect.DeepEqual(ids, want) {
		t.Errorf("message ids = %v, want %v (seq survives the reopen)", ids, want)
	}
	if got := calls[0].Properties[telemetry.TraceParentKey]; !strings.HasPrefix(got, "00-"+pollTrace+"-") {
		t.Errorf("first message's traceparent = %q, want the Reading's trace %s", got, pollTrace)
	}
	enq := h.spans.named("reading.enqueue")[0]
	if got := enq.SpanContext().TraceID().String(); got != pollTrace {
		t.Errorf("reading.enqueue trace = %s, want the poll's %s", got, pollTrace)
	}
	if got := enq.Parent().SpanID().String(); got != "b7ad6b7169203331" {
		t.Errorf("reading.enqueue parent = %s, want the poll span", got)
	}
	pub := waitSpans(t, h.spans, "publisher.publish", 1)[0]
	if pub.Parent().SpanID() != enq.SpanContext().SpanID() || pub.SpanContext().TraceID().String() != pollTrace {
		t.Errorf("publish span (trace %s, parent %s) does not continue reading.enqueue (%s)",
			pub.SpanContext().TraceID(), pub.Parent().SpanID(), enq.SpanContext().SpanID())
	}
}

// Run returns when its ctx ends, whether idle or waiting out a retry, and
// leaves no timer behind.
func TestRun_ReturnsWhenCtxEnds(t *testing.T) {
	h := newHarness(t)
	o := h.open()
	p := newPublisher()
	stop := h.run(o, p)
	stop() // idle

	p.refuse = 1
	stop = h.run(o, p)
	h.add(o, reading(t0, 225))
	waitPending(t, h.clk, retryDelay)
	stop() // waiting out the retry
	waitPending(t, h.clk)
	if got := len(p.calls()); got != 1 {
		t.Errorf("publishes = %d, want 1", got)
	}
}

// runCancellable starts o.Run(p) and returns its cancel, which does not wait,
// and a channel closed when Run returns.
func (h *harness) runCancellable(o *outbox.Outbox, p outbox.Publisher) (cancel context.CancelFunc, done <-chan struct{}) {
	ctx, cancel := context.WithCancel(context.Background())
	d := make(chan struct{})
	go func() {
		o.Run(ctx, p)
		close(d)
	}()
	h.t.Cleanup(func() { cancel(); <-d })
	return cancel, d
}

// reopenDepth closes o and reports how many records a reopen of the
// directory finds.
func (h *harness) reopenDepth(o *outbox.Outbox) int {
	h.t.Helper()
	if err := o.Close(); err != nil {
		h.t.Fatal(err)
	}
	return h.open().State().Depth
}

// A stop during a publish lets that attempt finish (#851): the publish
// reached IoT Hub, so its record is acknowledged and not published again on
// the next start. Run then returns without another attempt or a retry wait,
// and logs no "will retry" for it.
func TestRun_AStopDuringAPublishLetsItFinishAndAcknowledges(t *testing.T) {
	h := newHarness(t)
	o := h.open()
	p := newPublisher()
	p.release = make(chan struct{})
	h.add(o, reading(t0, 225))
	h.add(o, reading(t0.Add(time.Second), 226))
	cancel, done := h.runCancellable(o, p)

	waitCalls(t, p, 1)
	cancel()
	close(p.release)
	<-done

	if got := p.results(); len(got) != 1 || got[0] != nil {
		t.Fatalf("publish results = %v, want one success (the stop did not cancel it)", got)
	}
	if got := len(p.calls()); got != 1 {
		t.Errorf("publishes = %d, want 1 (none after the stop)", got)
	}
	if got := h.clk.Pending(); len(got) != 0 {
		t.Errorf("pending timers = %v, want none (no retry wait)", got)
	}
	if got := h.logs.lines(t, "publisher: PublishTelemetry failed, will retry"); len(got) != 0 {
		t.Errorf("will-retry lines = %v, want none", got)
	}
	// The attempt kept its span: the message names the publisher.publish span.
	pub := waitSpans(t, h.spans, "publisher.publish", 1)[0]
	if got := p.calls()[0].Properties[telemetry.TraceParentKey]; !strings.Contains(got, "-"+pub.SpanContext().SpanID().String()+"-") {
		t.Errorf("traceparent = %q, want the publish span %s", got, pub.SpanContext().SpanID())
	}
	noAckFailures(t, h)
	if got := h.reopenDepth(o); got != 1 {
		t.Errorf("depth after a reopen = %d, want 1 (only the unpublished second Reading)", got)
	}
}

// A stop during a publish that never answers waits out the publish timeout
// on the fake clock, then returns with the record still on disk and no retry
// wait.
func TestRun_AStopDuringAHungPublishReturnsAtTheTimeout(t *testing.T) {
	h := newHarness(t)
	o := h.open()
	p := newPublisher()
	p.block = true
	h.add(o, reading(t0, 225))
	cancel, done := h.runCancellable(o, p)

	waitPending(t, h.clk, publishTimeout)
	cancel()
	h.clk.Advance(publishTimeout - time.Nanosecond)
	if got := p.results(); len(got) != 0 {
		t.Fatalf("publish returned %v before the timeout; the stop cut it off", got)
	}
	h.clk.Advance(time.Nanosecond)
	<-done

	if got := p.results(); len(got) != 1 || !errors.Is(got[0], context.DeadlineExceeded) {
		t.Errorf("publish results = %v, want one context.DeadlineExceeded", got)
	}
	if got := len(p.calls()); got != 1 {
		t.Errorf("publishes = %d, want 1", got)
	}
	waitPending(t, h.clk)
	if got := len(h.logs.lines(t, "publisher: PublishTelemetry failed, will retry")); got != 1 {
		t.Errorf("will-retry lines = %d, want 1 (the timeout is a failure)", got)
	}
	if got := h.reopenDepth(o); got != 1 {
		t.Errorf("depth after a reopen = %d, want 1 (a timed-out publish is not acknowledged)", got)
	}
}

// --- Bad and old records ---------------------------------------------------

// enqueueRaw writes payloads to the queue in dir as the bytes given.
func enqueueRaw(t *testing.T, dir string, payloads ...string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	q, err := queue.Open(dir, queue.Options{})
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range payloads {
		if err := q.Enqueue([]byte(p)); err != nil {
			t.Fatal(err)
		}
	}
	if err := q.Close(); err != nil {
		t.Fatal(err)
	}
}

// An undecodable record at the head is skipped, and the next Reading is
// published.
func TestRun_SkipsAnUndecodableRecord(t *testing.T) {
	h := newHarness(t)
	enqueueRaw(t, h.dir, "not json")
	o := h.open()
	h.add(o, reading(t0, 225))
	p := newPublisher()
	h.run(o, p)

	waitCalls(t, p, 1)
	h.add(o, reading(t0.Add(time.Second), 226))
	calls := waitCalls(t, p, 2)
	for i, want := range []float64{225, 226} {
		if got := *decode(t, calls[i].Payload).SmokerTemp; got != want {
			t.Errorf("publish %d smoker temp = %v, want %v", i, got, want)
		}
	}
	if got := len(h.logs.lines(t, "publisher: skipping unparseable record")); got != 1 {
		t.Errorf("skip lines = %d, want 1", got)
	}
	noAckFailures(t, h)
}

// Records written by today's cmd/main.go, as literal bytes, drain unchanged:
// one with a traceparent and one without.
func TestRun_DrainsRecordsInTodaysShape(t *testing.T) {
	h := newHarness(t)
	const tp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
	enqueueRaw(t, h.dir,
		`{"ts":"2026-12-02T15:04:06Z","seq":7,"corr":"corr-7","tp":"`+tp+`","payload":{"deviceId":"meatgeek3","cookId":"cook-7","smokerTemp":225}}`,
		`{"ts":"2026-12-02T15:04:11Z","seq":8,"payload":{"deviceId":"meatgeek3","smokerTemp":226}}`,
	)
	o := h.open()
	p := newPublisher()
	h.run(o, p)
	calls := waitCalls(t, p, 2)

	if got, want := string(calls[0].Payload), `{"deviceId":"meatgeek3","cookId":"cook-7","smokerTemp":225}`; got != want {
		t.Errorf("first payload = %s, want %s", got, want)
	}
	if got, want := calls[0].Properties[iothub.MessageIDPropertyName], publish.MessageID(deviceID, time.Date(2026, 12, 2, 15, 4, 6, 0, time.UTC), 7); got != want {
		t.Errorf("first messageId = %q, want %q", got, want)
	}
	if got := calls[0].Properties[iothub.CorrelationIDPropertyName]; got != "corr-7" {
		t.Errorf("first correlation.id = %q, want corr-7", got)
	}
	if got := calls[0].Properties[telemetry.TraceParentKey]; !strings.HasPrefix(got, "00-4bf92f3577b34da6a3ce929d0e0e4736-") {
		t.Errorf("first traceparent = %q, want the record's trace", got)
	}
	if got, want := calls[1].Properties[iothub.MessageIDPropertyName], publish.MessageID(deviceID, time.Date(2026, 12, 2, 15, 4, 11, 0, time.UTC), 8); got != want {
		t.Errorf("second messageId = %q, want %q", got, want)
	}
	if _, ok := calls[1].Properties[iothub.CorrelationIDPropertyName]; ok {
		t.Errorf("second message has a correlation.id; its record has none")
	}
	pubs := waitSpans(t, h.spans, "publisher.publish", 2)
	if got := attr(pubs[0], telemetry.DimCookID); got != "cook-7" {
		t.Errorf("first publish cook.id = %q, want cook-7", got)
	}
	if pubs[1].Parent().IsValid() {
		t.Errorf("second publish span has parent %s; a record without tp starts from Run's ctx", pubs[1].Parent().SpanID())
	}
}

// --- State -----------------------------------------------------------------

func TestState_DepthAndOldest(t *testing.T) {
	h := newHarness(t)
	o := h.open()
	if got := o.State(); got != (telemetry.QueueState{}) {
		t.Errorf("empty State = %+v, want zero", got)
	}
	h.add(o, reading(t0, 225))
	h.add(o, reading(t0.Add(time.Minute), 226))
	if got, want := o.State(), (telemetry.QueueState{Depth: 2, Oldest: t0}); !got.Oldest.Equal(want.Oldest) || got.Depth != want.Depth {
		t.Errorf("State = %+v, want %+v", got, want)
	}
}

// An undecodable head counts in the depth but its age is unknown.
func TestState_UndecodableHeadHasNoOldest(t *testing.T) {
	h := newHarness(t)
	enqueueRaw(t, h.dir, "not json")
	o := h.open()
	if got := o.State(); got.Depth != 1 || !got.Oldest.IsZero() {
		t.Errorf("State = %+v, want depth 1 and zero oldest", got)
	}
}

// --- Failures --------------------------------------------------------------

// A failing Add logs its existing line inside the reading.enqueue span, with
// today's attributes, and returns the error.
func TestAdd_FailureIsLoggedInsideTheSpanAndReturned(t *testing.T) {
	h := newHarness(t)
	h.cooks.sessions = []cooksession.Session{{CookID: ptr("cook-1"), CorrelationID: ptr("corr-1")}}
	o := h.open()
	if err := o.Close(); err != nil {
		t.Fatal(err)
	}

	err := o.Add(context.Background(), reading(t0, 225))
	if !errors.Is(err, queue.ErrClosed) {
		t.Fatalf("Add on a closed outbox = %v, want queue.ErrClosed", err)
	}
	enq := waitSpans(t, h.spans, "reading.enqueue", 1)[0]
	lines := h.logs.lines(t, "queue.Enqueue failed; dropping sample")
	if len(lines) != 1 {
		t.Fatalf("failure lines = %d, want 1", len(lines))
	}
	if got, want := lines[0][telemetry.LogFieldSpanID], enq.SpanContext().SpanID().String(); got != want {
		t.Errorf("span_id = %v, want reading.enqueue's %s", got, want)
	}
	if got := attr(enq, telemetry.DimProcessingPath); got != "reading-enqueue" {
		t.Errorf("processing.path = %q, want reading-enqueue", got)
	}
	if got := attr(enq, telemetry.DimCookID); got != "cook-1" {
		t.Errorf("cook.id = %q, want cook-1", got)
	}
}

// A publish that outlives the timeout is cut off when the fake clock passes
// it, and is retried after the retry delay.
func TestRun_CutsOffAPublishAtTheTimeout(t *testing.T) {
	h := newHarness(t)
	o := h.open()
	p := newPublisher()
	p.block = true
	h.run(o, p)

	h.add(o, reading(t0, 225))
	waitPending(t, h.clk, publishTimeout)
	h.clk.Advance(publishTimeout - time.Nanosecond)
	if got := p.results(); len(got) != 0 {
		t.Fatalf("publish returned %v before the timeout", got)
	}
	h.clk.Advance(time.Nanosecond)
	await.Until(t, "the publish cut off", func() bool { return len(p.results()) == 1 },
		func() any { return p.results() }, p)
	if got := p.results()[0]; !errors.Is(got, context.DeadlineExceeded) {
		t.Errorf("publish ended with %v, want context.DeadlineExceeded", got)
	}
	waitPending(t, h.clk, retryDelay)
	if got := o.State().Depth; got != 1 {
		t.Errorf("depth = %d, want 1 (a cut-off publish is not acknowledged)", got)
	}
}

// Open creates the directory it's given, and fails when it can't.
func TestOpen_CreatesItsDirectoryOrFails(t *testing.T) {
	h := newHarness(t)
	h.dir = filepath.Join(t.TempDir(), "a", "b")
	h.open()
	if fi, err := os.Stat(h.dir); err != nil || !fi.IsDir() {
		t.Fatalf("Open did not create %s: %v", h.dir, err)
	}

	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if o, err := outbox.Open(filepath.Join(file, "queue"), h.opts); err == nil {
		_ = o.Close()
		t.Fatal("Open under a regular file succeeded, want an error")
	}
}

// Open refuses Options missing a required dependency, naming it, and creates
// nothing: without the check the Pi would start and panic at the first Add or
// publish instead.
func TestOpen_FailsWithoutARequiredOption(t *testing.T) {
	h := newHarness(t)
	for _, c := range []struct {
		name  string
		clear func(*outbox.Options)
	}{
		{"Clock", func(o *outbox.Options) { o.Clock = nil }},
		{"Tracer", func(o *outbox.Options) { o.Tracer = nil }},
		{"Metrics", func(o *outbox.Options) { o.Metrics = nil }},
		{"Cooks", func(o *outbox.Options) { o.Cooks = nil }},
	} {
		opts := h.opts
		c.clear(&opts)
		dir := filepath.Join(t.TempDir(), "queue")
		o, err := outbox.Open(dir, opts)
		if err == nil {
			_ = o.Close()
			t.Errorf("Open without %s succeeded, want an error", c.name)
			continue
		}
		if want := "Options." + c.name + " is required"; !strings.Contains(err.Error(), want) {
			t.Errorf("Open without %s = %q, want it to say %q", c.name, err, want)
		}
		if _, err := os.Stat(dir); !os.IsNotExist(err) {
			t.Errorf("Open without %s created %s", c.name, dir)
		}
	}
}

// out_of_range is logged once per Reading inside its span, with the fields,
// this Reading's count and the running total, never a value; an in-range
// Reading logs none.
func TestAdd_LogsOutOfRangeWithARunningTotal(t *testing.T) {
	h := newHarness(t)
	o := h.open()
	h.add(o, reading(t0, 225))
	h.add(o, outbox.Reading{TakenAt: t0, Status: wire.V1Status{Temps: wire.V1Temps{
		SmokerTemp: ptr(225.0), Food3Temp: ptr(2409.9),
	}}})
	h.add(o, outbox.Reading{TakenAt: t0, Status: wire.V1Status{Temps: wire.V1Temps{
		SmokerTemp: ptr(-900.0), Food1Temp: ptr(5000.0),
	}}})

	lines := h.logs.lines(t, "out_of_range")
	if len(lines) != 2 {
		t.Fatalf("out_of_range lines = %d, want 2", len(lines))
	}
	enq := h.spans.named("reading.enqueue")
	for i, want := range []struct {
		fields       []any
		count, total float64
		span         sdktrace.ReadOnlySpan
	}{
		{[]any{"food3"}, 1, 1, enq[1]},
		{[]any{"smoker", "food1"}, 2, 3, enq[2]},
	} {
		l := lines[i]
		if !reflect.DeepEqual(l["fields"], want.fields) || l["count"] != want.count || l["total"] != want.total {
			t.Errorf("line %d = %v, want fields %v count %v total %v", i, l, want.fields, want.count, want.total)
		}
		if got := l[telemetry.LogFieldSpanID]; got != want.span.SpanContext().SpanID().String() {
			t.Errorf("line %d span_id = %v, want its reading.enqueue span's", i, got)
		}
	}
	h.logs.mu.Lock()
	all := h.logs.buf.String()
	h.logs.mu.Unlock()
	if found := refusedValuesIn(t, all, refusedTemps); len(found) > 0 {
		t.Errorf("a refused value reached the logs: %v\n%s", found, all)
	}
}

// refusedTemps are the out-of-range temperatures the test above adds; none
// may reach a log line.
var refusedTemps = []string{"2409", "5000", "-900"}

// logIDFields are the fields a log line's own machinery fills with random or
// clock-derived text. A refused value cannot reach the logs through them, so
// refusedValuesIn skips them: a trace_id may hold "5000" by chance (#860).
var logIDFields = map[string]bool{
	telemetry.LogFieldTraceID: true,
	telemetry.LogFieldSpanID:  true,
	"time":                    true,
}

// refusedValuesIn returns each needle found in the values of the JSON log
// lines in logs, nested values and keys included, numbers written the way
// strconv writes them, and the top-level ID and time fields skipped.
func refusedValuesIn(t *testing.T, logs string, needles []string) []string {
	t.Helper()
	var texts []string
	var walk func(v any)
	walk = func(v any) {
		switch v := v.(type) {
		case map[string]any:
			for k, e := range v {
				texts = append(texts, k)
				walk(e)
			}
		case []any:
			for _, e := range v {
				walk(e)
			}
		case float64:
			texts = append(texts, strconv.FormatFloat(v, 'f', -1, 64))
		case string:
			texts = append(texts, v)
		}
	}
	for _, l := range strings.Split(strings.TrimSpace(logs), "\n") {
		if l == "" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(l), &m); err != nil {
			t.Fatalf("log line is not JSON: %q", l)
		}
		for k, v := range m {
			if logIDFields[k] {
				continue
			}
			texts = append(texts, k)
			walk(v)
		}
	}
	var found []string
	for _, n := range needles {
		for _, s := range texts {
			if strings.Contains(s, n) {
				found = append(found, n)
				break
			}
		}
	}
	return found
}

// The check above looks at a log line's values, not its raw text: an ID that
// happens to hold a refused value's digits passes, and the value itself in
// any field, nested or inside a string, fails (#860).
func TestRefusedValuesIn(t *testing.T) {
	for _, c := range []struct {
		name, line string
		want       []string
	}{
		{"an ID holds the digits", `{"msg":"out_of_range","count":2,"total":3,"fields":["smoker","food1"],"trace_id":"75d774b596ae5000319f10ee6d071369","span_id":"fb02-9002409c","time":"2026-12-10T05:00:00Z"}`, nil},
		{"a number field", `{"msg":"out_of_range","temp":5000,"trace_id":"00"}`, []string{"5000"}},
		{"a decimal", `{"msg":"out_of_range","temp":2409.9}`, []string{"2409"}},
		{"a negative inside a string", `{"msg":"smoker at -900F"}`, []string{"-900"}},
		{"nested", `{"msg":"x","reading":{"temps":[225,{"food1":5000}]}}`, []string{"5000"}},
		{"a nested trace_id is not skipped", `{"msg":"x","reading":{"trace_id":"5000"}}`, []string{"5000"}},
		{"a key", `{"msg":"x","5000":true}`, []string{"5000"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := refusedValuesIn(t, c.line+"\n", refusedTemps); !reflect.DeepEqual(got, c.want) {
				t.Errorf("refusedValuesIn = %v, want %v", got, c.want)
			}
		})
	}
}
