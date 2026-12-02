// Package httptrace wires W3C trace-context continuation onto the
// device-controller's inbound HTTP hop (MG-6).
//
// The data-pusher collector (the client of this hop) injects a `traceparent`
// header; Handler extracts it and opens a server span parented to the upstream
// span around the whole request, so the device-controller span continues the
// data-pusher trace instead of starting a detached root, and every line logged
// with the request's context while it is served carries that span's trace_id
// and span_id (internal/logging).
//
// otelhttp is not a project dependency, so extraction is done manually with the
// globally installed propagator (propagation.TraceContext, set by
// telemetry.Setup) rather than by wrapping the http.Handler with otelhttp.
package httptrace

import (
	"context"
	"net/http"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/trace"
)

// Handler serves next inside a server span that continues the request's
// inbound W3C trace. next gets the request with the span in its context, and
// the span ends once next returns.
func Handler(tracer trace.Tracer, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx, span := StartSpanFromRequest(tracer, r)
		defer span.End()
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// StartSpanFromRequest extracts the W3C trace context carried on r's headers
// using the globally installed propagator and starts a server span parented to
// the extracted (possibly remote) span context. The returned context carries the
// new span; the caller owns ending it. Exposed for direct use and testing.
func StartSpanFromRequest(tracer trace.Tracer, r *http.Request) (context.Context, trace.Span) {
	ctx := otel.GetTextMapPropagator().Extract(r.Context(), propagation.HeaderCarrier(r.Header))
	return tracer.Start(
		ctx,
		"device-controller "+r.Method+" "+r.URL.Path,
		trace.WithSpanKind(trace.SpanKindServer),
	)
}
