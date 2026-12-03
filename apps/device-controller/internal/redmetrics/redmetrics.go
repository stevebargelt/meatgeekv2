// Package redmetrics records the device-controller's RED metrics (rate,
// errors, duration; #433 decision 7, #591): one count and one duration for
// each HTTP request it serves and for each probe read, per Port. Every
// measurement carries the Device id.
//
// Metrics are aggregated in the process and exported whole by the
// MeterProvider (telemetry.Setup), so the counts are exact whatever traces
// are sampled. Probe read errors per Port are the probe read counter with
// outcome "error".
//
// The names follow the API's (apps/api/src/shared/telemetry/metrics.ts):
// meatgeek.<what>.<count> for the counter, <...>_ms for the histogram.
package redmetrics

import (
	"context"
	"errors"
	"net/http"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
)

// Metric names.
const (
	HTTPRequests      = "meatgeek.controller.http.requests"
	HTTPDuration      = "meatgeek.controller.http.duration_ms"
	ProbeReads        = "meatgeek.controller.probe.reads"
	ProbeReadDuration = "meatgeek.controller.probe.read_duration_ms"
)

// Attribute keys and values.
const (
	AttrDeviceID    = "device.id"
	AttrRoute       = "route"
	AttrStatusClass = "status_class"
	AttrPort        = "port"
	AttrOutcome     = "outcome"

	OutcomeOK    = "ok"
	OutcomeError = "error"

	// RouteGetStatus and RouteGetTemps are the two command routes; every
	// other path is RouteOther, so a stray path cannot add a series.
	RouteGetStatus = "/api/robots/MeatGeekBot/commands/get_status"
	RouteGetTemps  = "/api/robots/MeatGeekBot/commands/get_temps"
	RouteOther     = "other"
)

const meterName = "device-controller"

// probeBuckets are the probe read duration bounds in ms: one SPI transfer
// takes well under a millisecond, so the SDK's default bounds (0, 5, 10, ...)
// would put every read in one bucket.
var probeBuckets = []float64{0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 25, 50, 100}

// Recorder records the RED metrics. Build it with New; it is safe for
// concurrent use.
type Recorder struct {
	device       attribute.KeyValue
	now          func() time.Time
	httpRequests metric.Int64Counter
	httpDuration metric.Float64Histogram
	probeReads   metric.Int64Counter
	probeDur     metric.Float64Histogram
}

// New builds a Recorder on mp, tagging every measurement with deviceID.
// now is the clock durations are measured with; main passes time.Now.
func New(mp metric.MeterProvider, deviceID string, now func() time.Time) (*Recorder, error) {
	if mp == nil {
		return nil, errors.New("redmetrics: no MeterProvider")
	}
	if now == nil {
		return nil, errors.New("redmetrics: no clock")
	}
	m := mp.Meter(meterName)
	r := &Recorder{device: attribute.String(AttrDeviceID, deviceID), now: now}
	var err, e error
	r.httpRequests, e = m.Int64Counter(HTTPRequests,
		metric.WithUnit("{request}"),
		metric.WithDescription("HTTP requests served, by route and status class"))
	err = errors.Join(err, e)
	r.httpDuration, e = m.Float64Histogram(HTTPDuration,
		metric.WithUnit("ms"),
		metric.WithDescription("Time to serve an HTTP request, by route and status class"))
	err = errors.Join(err, e)
	r.probeReads, e = m.Int64Counter(ProbeReads,
		metric.WithUnit("{read}"),
		metric.WithDescription("Probe reads from the ADC, by Port and outcome"))
	err = errors.Join(err, e)
	r.probeDur, e = m.Float64Histogram(ProbeReadDuration,
		metric.WithUnit("ms"),
		metric.WithDescription("Time to read a probe from the ADC, by Port and outcome"),
		metric.WithExplicitBucketBoundaries(probeBuckets...))
	err = errors.Join(err, e)
	if err != nil {
		return nil, err
	}
	return r, nil
}

// Middleware counts and times each request next serves. Wrap it outermost,
// so a 500 another wrapper answers is counted. A panic that escapes next is
// counted as 5xx and passed on.
func (r *Recorder) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		start := r.now()
		sw := &statusWriter{ResponseWriter: w}
		completed := false
		defer func() {
			code := sw.code
			if !completed {
				code = http.StatusInternalServerError
			}
			set := metric.WithAttributeSet(attribute.NewSet(
				r.device,
				attribute.String(AttrRoute, route(req.URL.Path)),
				attribute.String(AttrStatusClass, statusClass(code)),
			))
			r.record(req.Context(), r.httpRequests, r.httpDuration, start, set)
		}()
		next.ServeHTTP(sw, req)
		completed = true
	})
}

// ReadProbe runs read (one ADC read of Port port), counts and times it, and
// returns its result unchanged.
func (r *Recorder) ReadProbe(port int, read func() (int, error)) (int, error) {
	start := r.now()
	v, err := read()
	outcome := OutcomeOK
	if err != nil {
		outcome = OutcomeError
	}
	set := metric.WithAttributeSet(attribute.NewSet(
		r.device,
		attribute.Int(AttrPort, port),
		attribute.String(AttrOutcome, outcome),
	))
	r.record(context.Background(), r.probeReads, r.probeDur, start, set)
	return v, err
}

func (r *Recorder) record(ctx context.Context, c metric.Int64Counter, h metric.Float64Histogram, start time.Time, set metric.MeasurementOption) {
	ms := float64(r.now().Sub(start)) / float64(time.Millisecond)
	c.Add(ctx, 1, set)
	h.Record(ctx, ms, set)
}

func route(path string) string {
	switch path {
	case RouteGetStatus, RouteGetTemps:
		return path
	default:
		return RouteOther
	}
}

// statusClass is "2xx" for 200..299 and so on. 0 (nothing written) is what
// net/http sends as 200.
func statusClass(code int) string {
	if code == 0 {
		code = http.StatusOK
	}
	switch code / 100 {
	case 1:
		return "1xx"
	case 2:
		return "2xx"
	case 3:
		return "3xx"
	case 4:
		return "4xx"
	case 5:
		return "5xx"
	default:
		return "other"
	}
}

// statusWriter remembers the status code written first.
type statusWriter struct {
	http.ResponseWriter
	code int
}

func (s *statusWriter) WriteHeader(code int) {
	if s.code == 0 {
		s.code = code
	}
	s.ResponseWriter.WriteHeader(code)
}

func (s *statusWriter) Write(b []byte) (int, error) {
	if s.code == 0 {
		s.code = http.StatusOK
	}
	return s.ResponseWriter.Write(b)
}

// Flush keeps gobot's event-stream route working through the wrapper.
func (s *statusWriter) Flush() {
	if f, ok := s.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}
