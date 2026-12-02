package telemetry

import (
	"github.com/sirupsen/logrus"
	"go.opentelemetry.io/otel/trace"
)

// Log fields that join a log line to its trace in Azure Monitor (#433
// decision 6). The collector reads the line from journald; a KQL query parses
// these two out of the JSON body and matches them to the span's TraceId and
// SpanId. device-controller writes the same two keys.
const (
	LogFieldTraceID = "trace_id"
	LogFieldSpanID  = "span_id"
)

// TraceHook stamps trace_id and span_id on every logrus entry whose context
// (entry.WithContext) carries a valid span. A line logged without a context,
// or outside any span, is left alone. setupLogging installs it on the
// standard logger.
type TraceHook struct{}

// Levels is every level: a debug line inside a span joins its trace too.
func (TraceHook) Levels() []logrus.Level { return logrus.AllLevels }

// Fire adds the span's ids to the entry.
func (TraceHook) Fire(entry *logrus.Entry) error {
	if entry.Context == nil {
		return nil
	}
	sc := trace.SpanContextFromContext(entry.Context)
	if !sc.IsValid() {
		return nil
	}
	entry.Data[LogFieldTraceID] = sc.TraceID().String()
	entry.Data[LogFieldSpanID] = sc.SpanID().String()
	return nil
}
