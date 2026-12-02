// Package logging is device-controller's structured log: one JSON object per
// line on stdout, which journald keeps and the Device's collector ships to
// Azure Monitor (#433 decision 6). The keys match data-pusher's logrus JSON
// (time, level in lower case, msg, an error under "error", then the line's
// fields; logrus sorts its keys, so the order differs), and a line logged with a
// context that carries a span has that span's trace_id and span_id, so it joins
// its trace.
package logging

import (
	"context"
	"io"
	"log/slog"
	"math"
	"strings"
	"time"

	"go.opentelemetry.io/otel/trace"
)

// The fields that join a line to its trace; data-pusher writes the same two
// (telemetry.LogFieldTraceID and LogFieldSpanID in apps/data-pusher).
const (
	TraceIDKey = "trace_id"
	SpanIDKey  = "span_id"
)

// ErrorKey is the field an error is logged under, logrus's (data-pusher's
// WithError) key, so one query reads both services' errors.
const ErrorKey = "error"

// Err is the error field of a line.
func Err(err error) slog.Attr {
	return slog.Any(ErrorKey, err)
}

// NewLogger returns a JSON logger writing to w at level and above.
func NewLogger(w io.Writer, level slog.Leveler) *slog.Logger {
	return slog.New(traceHandler{slog.NewJSONHandler(w, &slog.HandlerOptions{
		Level:       level,
		ReplaceAttr: matchDataPusher,
	})})
}

// Setup makes NewLogger(w, slog.LevelInfo) the default logger. slog.SetDefault
// also sends the standard log package (and so gobot's own lines) through it,
// at Info.
func Setup(w io.Writer) {
	slog.SetDefault(NewLogger(w, slog.LevelInfo))
}

// matchDataPusher writes the level as logrus does ("info", "warning", "error")
// and the time as RFC 3339, so both services' lines parse the same way.
func matchDataPusher(groups []string, a slog.Attr) slog.Attr {
	if len(groups) > 0 {
		return a
	}
	switch a.Key {
	case slog.LevelKey:
		level, ok := a.Value.Any().(slog.Level)
		if !ok {
			return a
		}
		name := strings.ToLower(level.String())
		if level == slog.LevelWarn {
			name = "warning"
		}
		return slog.String(slog.LevelKey, name)
	case slog.TimeKey:
		if a.Value.Kind() == slog.KindTime {
			return slog.String(slog.TimeKey, a.Value.Time().Format(time.RFC3339))
		}
	}
	return a
}

// traceHandler adds trace_id and span_id to a record whose context carries a
// valid span.
type traceHandler struct{ slog.Handler }

func (h traceHandler) Handle(ctx context.Context, r slog.Record) error {
	if sc := trace.SpanContextFromContext(ctx); sc.IsValid() {
		r.AddAttrs(
			slog.String(TraceIDKey, sc.TraceID().String()),
			slog.String(SpanIDKey, sc.SpanID().String()),
		)
	}
	return h.Handler.Handle(ctx, r)
}

func (h traceHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	return traceHandler{h.Handler.WithAttrs(attrs)}
}

func (h traceHandler) WithGroup(name string) slog.Handler {
	return traceHandler{h.Handler.WithGroup(name)}
}

// Number is a float field that is null when v is NaN or Inf (a Probe with no
// reading), which slog's JSON handler cannot encode: it would write the field as
// the string "!ERROR:json: unsupported value: NaN".
func Number(key string, v float64) slog.Attr {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return slog.Any(key, nil)
	}
	return slog.Float64(key, v)
}
