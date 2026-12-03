package redmetrics

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"go.opentelemetry.io/otel/attribute"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
)

// fakeClock returns the times it was given, one per call; each HTTP request
// and probe read reads it twice (start, end). Running out fails the test.
type fakeClock struct {
	t     *testing.T
	times []time.Time
}

func (c *fakeClock) now() time.Time {
	c.t.Helper()
	if len(c.times) == 0 {
		c.t.Fatal("fake clock read more often than expected")
	}
	next := c.times[0]
	c.times = c.times[1:]
	return next
}

// steps gives a clock whose reads come in (start, end) pairs, each pair
// d apart.
func steps(t *testing.T, ds ...time.Duration) *fakeClock {
	base := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	c := &fakeClock{t: t}
	for _, d := range ds {
		c.times = append(c.times, base, base.Add(d))
	}
	return c
}

func newRecorder(t *testing.T, clock *fakeClock) (*Recorder, *sdkmetric.ManualReader) {
	t.Helper()
	reader := sdkmetric.NewManualReader()
	mp := sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader))
	t.Cleanup(func() { _ = mp.Shutdown(context.Background()) })
	r, err := New(mp, "meatgeek3", clock.now)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	return r, reader
}

func collect(t *testing.T, reader *sdkmetric.ManualReader) map[string]metricdata.Metrics {
	t.Helper()
	var rm metricdata.ResourceMetrics
	if err := reader.Collect(context.Background(), &rm); err != nil {
		t.Fatalf("Collect: %v", err)
	}
	out := map[string]metricdata.Metrics{}
	for _, sm := range rm.ScopeMetrics {
		for _, m := range sm.Metrics {
			out[m.Name] = m
		}
	}
	return out
}

func attrs(kv ...attribute.KeyValue) attribute.Set { return attribute.NewSet(kv...) }

// key is the map key counts uses for an attribute set.
func key(kv ...attribute.KeyValue) attribute.Distinct {
	s := attribute.NewSet(kv...)
	return s.Equivalent()
}

// counts maps each data point's attribute set to its value.
func counts(t *testing.T, m metricdata.Metrics) map[attribute.Distinct]int64 {
	t.Helper()
	sum, ok := m.Data.(metricdata.Sum[int64])
	if !ok {
		t.Fatalf("%s: data is %T, want Sum[int64]", m.Name, m.Data)
	}
	if !sum.IsMonotonic {
		t.Fatalf("%s: counter is not monotonic", m.Name)
	}
	out := map[attribute.Distinct]int64{}
	for _, dp := range sum.DataPoints {
		out[dp.Attributes.Equivalent()] = dp.Value
	}
	return out
}

// histogram returns the one data point with the given attributes.
func histogram(t *testing.T, m metricdata.Metrics, want attribute.Set) metricdata.HistogramDataPoint[float64] {
	t.Helper()
	h, ok := m.Data.(metricdata.Histogram[float64])
	if !ok {
		t.Fatalf("%s: data is %T, want Histogram[float64]", m.Name, m.Data)
	}
	for _, dp := range h.DataPoints {
		if dp.Attributes.Equals(&want) {
			return dp
		}
	}
	t.Fatalf("%s: no data point with %v; have %d points", m.Name, want.ToSlice(), len(h.DataPoints))
	return metricdata.HistogramDataPoint[float64]{}
}

func serve(h http.Handler, path string) {
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, path, nil))
}

func TestMiddleware_CountsRequestsByRouteAndStatusClass(t *testing.T) {
	r, reader := newRecorder(t, steps(t, 0, 0, 0, 0))
	h := r.Middleware(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		switch req.URL.Path {
		case "/api/robots/MeatGeekBot/commands/get_status":
			_, _ = w.Write([]byte("{}")) // no WriteHeader: net/http sends 200
		case "/broken":
			w.WriteHeader(http.StatusInternalServerError)
		default:
			http.NotFound(w, req)
		}
	}))

	serve(h, "/api/robots/MeatGeekBot/commands/get_status")
	serve(h, "/api/robots/MeatGeekBot/commands/get_status")
	serve(h, "/broken")
	serve(h, "/no/such/route")

	got := counts(t, collect(t, reader)[HTTPRequests])
	dev := attribute.String(AttrDeviceID, "meatgeek3")
	want := map[attribute.Distinct]int64{
		key(dev, attribute.String(AttrRoute, RouteGetStatus), attribute.String(AttrStatusClass, "2xx")): 2,
		key(dev, attribute.String(AttrRoute, RouteOther), attribute.String(AttrStatusClass, "5xx")):     1,
		key(dev, attribute.String(AttrRoute, RouteOther), attribute.String(AttrStatusClass, "4xx")):     1,
	}
	if len(got) != len(want) {
		t.Fatalf("got %d attribute sets, want %d: %v", len(got), len(want), got)
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("count for %v = %d, want %d", k, got[k], v)
		}
	}
}

func TestMiddleware_RecordsDurationInMilliseconds(t *testing.T) {
	r, reader := newRecorder(t, steps(t, 40*time.Millisecond))
	h := r.Middleware(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	serve(h, "/api/robots/MeatGeekBot/commands/get_temps")

	dp := histogram(t, collect(t, reader)[HTTPDuration], attrs(
		attribute.String(AttrDeviceID, "meatgeek3"),
		attribute.String(AttrRoute, RouteGetTemps),
		attribute.String(AttrStatusClass, "2xx"),
	))
	if dp.Count != 1 || dp.Sum != 40 {
		t.Fatalf("duration point: count %d sum %v, want 1 and 40 (ms)", dp.Count, dp.Sum)
	}
}

func TestMiddleware_PanicPastItIsCountedAs5xx(t *testing.T) {
	// The handler wraps Recover in production, but a panic that escapes must
	// still be counted (net/http answers nothing: a 5xx to the client).
	r, reader := newRecorder(t, steps(t, 0))
	h := r.Middleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("boom") }))

	func() {
		defer func() {
			if v := recover(); v != "boom" {
				t.Fatalf("panic not passed on: %v", v)
			}
		}()
		serve(h, "/api/robots/MeatGeekBot/commands/get_status")
	}()

	got := counts(t, collect(t, reader)[HTTPRequests])
	k := key(attribute.String(AttrDeviceID, "meatgeek3"), attribute.String(AttrRoute, RouteGetStatus),
		attribute.String(AttrStatusClass, "5xx"))
	if got[k] != 1 {
		t.Fatalf("panicking request counts: %v, want one 5xx", got)
	}
}

func TestMiddleware_KeepsFlusher(t *testing.T) {
	// gobot's event-stream route needs http.Flusher through every wrapper.
	r, _ := newRecorder(t, steps(t, 0))
	var flushed bool
	h := r.Middleware(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		f, ok := w.(http.Flusher)
		if !ok {
			t.Fatal("writer lost http.Flusher")
		}
		f.Flush()
		flushed = true
	}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/events", nil))
	if !flushed || !rec.Flushed {
		t.Fatal("Flush did not reach the underlying writer")
	}
}

func TestRoute_KnownCommandsAndEverythingElse(t *testing.T) {
	cases := map[string]string{
		"/api/robots/MeatGeekBot/commands/get_status": RouteGetStatus,
		"/api/robots/MeatGeekBot/commands/get_temps":  RouteGetTemps,
		"/api/robots/MeatGeekBot/commands/get_temps/": RouteOther,
		"/api/robots/Other/commands/get_status":       RouteOther,
		"/api/robots/MeatGeekBot/commands/x123":       RouteOther,
		"/":                                           RouteOther,
	}
	for path, want := range cases {
		if got := route(path); got != want {
			t.Errorf("route(%q) = %q, want %q", path, got, want)
		}
	}
}

func TestStatusClass(t *testing.T) {
	cases := map[int]string{0: "2xx", 101: "1xx", 200: "2xx", 204: "2xx", 302: "3xx", 404: "4xx", 500: "5xx", 503: "5xx", 600: "other"}
	for code, want := range cases {
		if got := statusClass(code); got != want {
			t.Errorf("statusClass(%d) = %q, want %q", code, got, want)
		}
	}
}

func TestReadProbe_CountsOutcomePerPortAndReturnsTheRead(t *testing.T) {
	r, reader := newRecorder(t, steps(t, 0, 0, 0))
	readErr := errors.New("spi: transfer failed")

	if v, err := r.ReadProbe(0, func() (int, error) { return 512, nil }); v != 512 || err != nil {
		t.Fatalf("ReadProbe ok = (%d, %v), want (512, nil)", v, err)
	}
	if _, err := r.ReadProbe(2, func() (int, error) { return 0, readErr }); !errors.Is(err, readErr) {
		t.Fatalf("ReadProbe error = %v, want the read's error", err)
	}
	if _, err := r.ReadProbe(2, func() (int, error) { return 0, readErr }); !errors.Is(err, readErr) {
		t.Fatalf("ReadProbe error = %v, want the read's error", err)
	}

	got := counts(t, collect(t, reader)[ProbeReads])
	dev := attribute.String(AttrDeviceID, "meatgeek3")
	want := map[attribute.Distinct]int64{
		key(dev, attribute.Int(AttrPort, 0), attribute.String(AttrOutcome, OutcomeOK)):    1,
		key(dev, attribute.Int(AttrPort, 2), attribute.String(AttrOutcome, OutcomeError)): 2,
	}
	if len(got) != len(want) {
		t.Fatalf("got %d attribute sets, want %d: %v", len(got), len(want), got)
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("count for %v = %d, want %d", k, got[k], v)
		}
	}
}

func TestReadProbe_RecordsDurationInMilliseconds(t *testing.T) {
	r, reader := newRecorder(t, steps(t, 1500*time.Microsecond))

	_, _ = r.ReadProbe(4, func() (int, error) { return 100, nil })

	dp := histogram(t, collect(t, reader)[ProbeReadDuration], attrs(
		attribute.String(AttrDeviceID, "meatgeek3"),
		attribute.Int(AttrPort, 4),
		attribute.String(AttrOutcome, OutcomeOK),
	))
	if dp.Count != 1 || dp.Sum != 1.5 {
		t.Fatalf("duration point: count %d sum %v, want 1 and 1.5 (ms)", dp.Count, dp.Sum)
	}
}

func TestNew_RequiresProviderAndClock(t *testing.T) {
	mp := sdkmetric.NewMeterProvider()
	t.Cleanup(func() { _ = mp.Shutdown(context.Background()) })
	if _, err := New(nil, "meatgeek3", steps(t).now); err == nil {
		t.Error("New with no MeterProvider: want an error")
	}
	if _, err := New(mp, "meatgeek3", nil); err == nil {
		t.Error("New with no clock: want an error")
	}
}
