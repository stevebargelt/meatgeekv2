// Package outbox owns a Reading's journey from collection to acceptance by IoT
// Hub. Add stamps the Reading with the Cook current at that moment and
// persists it to the disk queue (internal/queue); Run publishes the queue
// head-first, acknowledging a record only once IoT Hub accepts it, and retries
// a refused publish after a delay. Every wait goes through an injected
// clock.Clock, so tests drive it with clocktest.Fake.
//
// It replaced cmd/main.go's enqueuer and publisher loops (#837, #840): the
// payload, message id, properties, spans, attributes, log lines and metrics are
// theirs. The one difference is that an empty queue waits for Add's wake-up
// instead of polling every 100 ms.
package outbox

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sync"
	"time"

	"github.com/sirupsen/logrus"
	"go.opentelemetry.io/otel/trace"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/cooksession"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/publish"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/queue"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/wire"
)

// Reading is one collected status: what the device-controller reported, when,
// and the W3C traceparent of the poll that read it ("" when there is none).
type Reading struct {
	Status      wire.V1Status
	TakenAt     time.Time
	Traceparent string
}

// Publisher is how Run reaches IoT Hub.
type Publisher interface {
	PublishTelemetry(ctx context.Context, payload []byte, properties map[string]string) error
}

// Cooks is where Add reads the current Cook: one snapshot per Reading, so the
// cook id and correlation id come from the same twin version.
type Cooks interface {
	Snapshot() cooksession.Session
}

// Options configures an Outbox. Clock, Tracer, Metrics and Cooks are required:
// Open fails without them.
type Options struct {
	Clock    clock.Clock
	Tracer   trace.Tracer
	Metrics  *telemetry.Metrics
	DeviceID string
	Cooks    Cooks
	// RetryDelay is the wait after a refused publish before the same record
	// is tried again; 2 s when 0.
	RetryDelay time.Duration
	// PublishTimeout bounds each publish attempt; 30 s when 0.
	PublishTimeout time.Duration
}

// Outbox is the Reading outbox. Add and Run may run concurrently.
type Outbox struct {
	opts Options
	q    *queue.Queue
	wake chan struct{} // holds at most one signal: "the queue may have grown"

	addMu           sync.Mutex // one Add at a time, so seq order is queue order
	outOfRangeTotal uint64
}

// record is the queue record: the rendered TemperatureReading plus what Run
// needs to mint the message id and properties. Its JSON shape is the one
// cmd/main.go's queueRecord wrote before #840, so records already on a Pi's
// disk drain unchanged.
type record struct {
	Timestamp   time.Time `json:"ts"`
	Seq         uint64    `json:"seq"`
	Correlation string    `json:"corr,omitempty"`
	// Traceparent is the reading.enqueue span's W3C context, persisted so the
	// publish span continues the Reading's trace across a restart. Empty for
	// records written before it existed.
	Traceparent string          `json:"tp,omitempty"`
	Payload     json.RawMessage `json:"payload"`
}

// Open creates dir if needed and opens the disk queue in it. It fails when
// Options lacks Clock, Tracer, Metrics or Cooks, rather than panicking at the
// first Add or publish.
func Open(dir string, opts Options) (*Outbox, error) {
	switch {
	case opts.Clock == nil:
		return nil, errors.New("outbox: Options.Clock is required")
	case opts.Tracer == nil:
		return nil, errors.New("outbox: Options.Tracer is required")
	case opts.Metrics == nil:
		return nil, errors.New("outbox: Options.Metrics is required")
	case opts.Cooks == nil:
		return nil, errors.New("outbox: Options.Cooks is required")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("outbox: mkdir %s: %w", dir, err)
	}
	q, err := queue.Open(dir, queue.Options{})
	if err != nil {
		return nil, fmt.Errorf("outbox: open queue: %w", err)
	}
	if opts.RetryDelay == 0 {
		opts.RetryDelay = 2 * time.Second
	}
	if opts.PublishTimeout == 0 {
		opts.PublishTimeout = 30 * time.Second
	}
	return &Outbox{opts: opts, q: q, wake: make(chan struct{}, 1)}, nil
}

// Close closes the queue.
func (o *Outbox) Close() error { return o.q.Close() }

// Add persists r, stamped with the current Cook, inside a reading.enqueue span
// that continues r's trace, and wakes Run. A failure is logged inside the span
// and returned; the Reading is then dropped.
func (o *Outbox) Add(ctx context.Context, r Reading) error {
	o.addMu.Lock()
	defer o.addMu.Unlock()

	// Continue the poll's trace (no new root), so one trace id spans poll ->
	// device request -> queue record -> publish -> IoT message (MG-33 F2).
	readingCtx, span := o.opts.Tracer.Start(telemetry.ContextFromTraceparent(ctx, r.Traceparent), "reading.enqueue")
	defer span.End()
	log := logrus.WithContext(readingCtx)
	o.logOutOfRange(log, r.Status.Temps)

	snap := o.opts.Cooks.Snapshot()
	payload, err := publish.ReadingPayload(r.Status, r.TakenAt, snap.CookID)
	if err != nil {
		log.WithError(err).Error("build queue record failed; dropping sample")
		return err
	}
	rec := record{
		Timestamp:   r.TakenAt,
		Seq:         o.q.NextSeq(),
		Correlation: derefOrEmpty(snap.CorrelationID),
		Traceparent: telemetry.ExtractTraceparent(readingCtx),
		Payload:     payload,
	}
	span.SetAttributes(telemetry.Dimensions{
		DeviceID:       o.opts.DeviceID,
		CookID:         derefOrEmpty(snap.CookID),
		CorrelationID:  rec.Correlation,
		ProcessingPath: "reading-enqueue",
	}.Attributes()...)
	recBytes, err := json.Marshal(rec)
	if err != nil {
		log.WithError(err).Error("marshal queueRecord failed; dropping sample")
		return err
	}
	if err := o.q.Enqueue(recBytes); err != nil {
		log.WithError(err).Error("queue.Enqueue failed; dropping sample")
		return err
	}
	select {
	case o.wake <- struct{}{}:
	default: // a wake-up is already pending
	}
	return nil
}

// logOutOfRange logs, in one line per Reading, the smoker and probe
// temperatures the mapper publishes as "no reading" because they are outside
// the plausible range (wire.OutOfRangeFields, HAR-151): `out_of_range` with
// the field names, this Reading's count and the running total. Never the
// values.
func (o *Outbox) logOutOfRange(log *logrus.Entry, temps wire.V1Temps) {
	fields := wire.OutOfRangeFields(temps)
	if len(fields) == 0 {
		return
	}
	o.outOfRangeTotal += uint64(len(fields))
	log.WithFields(logrus.Fields{
		"fields": fields,
		"count":  len(fields),
		"total":  o.outOfRangeTotal,
	}).Warn("out_of_range")
}

// State is what the queue gauges read: how many Readings wait and when the
// oldest was taken. Oldest is zero when the queue is empty or its head cannot
// be read or decoded.
func (o *Outbox) State() telemetry.QueueState {
	state := telemetry.QueueState{Depth: o.q.Len()}
	if state.Depth == 0 {
		return state
	}
	if _, payload, ok := o.q.Peek(); ok {
		var rec record
		if json.Unmarshal(payload, &rec) == nil {
			state.Oldest = rec.Timestamp
		}
	}
	return state
}

// Run publishes the queue head-first through p until ctx ends. A record is
// acknowledged only when its publish succeeds; after a refused publish Run
// waits RetryDelay and tries the same record again. An undecodable record is
// logged and skipped. On an empty queue Run waits for Add's wake-up.
//
// When ctx ends during a publish, that attempt still runs to its own end (a
// success, a refusal or PublishTimeout); a success is acknowledged. Run then
// returns without another attempt or a retry wait. When ctx ends while Run
// is idle or waiting out a retry, Run returns at once.
func (o *Outbox) Run(ctx context.Context, p Publisher) {
	for ctx.Err() == nil {
		id, payload, ok := o.q.Peek()
		if !ok {
			select {
			case <-ctx.Done():
			case <-o.wake:
			}
			continue
		}

		var rec record
		if err := json.Unmarshal(payload, &rec); err != nil {
			// Skip rather than block the queue forever.
			logrus.WithError(err).
				WithField("queueId", id).
				Error("publisher: skipping unparseable record")
			if aErr := o.q.Ack(id); aErr != nil {
				logrus.WithError(aErr).Error("publisher: Ack after skip failed")
			}
			continue
		}

		if err := o.publish(ctx, p, rec); err != nil {
			if ctx.Err() != nil {
				return // stopping: the record waits on disk for the next start
			}
			timer := o.opts.Clock.NewTimer(o.opts.RetryDelay)
			select {
			case <-ctx.Done():
				timer.Stop()
			case <-timer.C():
			}
			continue
		}

		if aErr := o.q.Ack(id); aErr != nil {
			logrus.WithError(aErr).
				WithField("queueId", id).
				Error("publisher: Ack failed")
		}
	}
}

// publish sends one record inside a publisher.publish span that continues the
// record's persisted trace (or descends from ctx when it has none).
func (o *Outbox) publish(ctx context.Context, p Publisher, rec record) error {
	publishCtx, span := o.opts.Tracer.Start(telemetry.ContextFromTraceparent(ctx, rec.Traceparent), "publisher.publish")
	defer span.End()

	messageID := publish.MessageID(o.opts.DeviceID, rec.Timestamp, rec.Seq)
	props := publish.Properties(publishCtx, messageID, rec.Correlation)
	span.SetAttributes(telemetry.Dimensions{
		DeviceID:       o.opts.DeviceID,
		CookID:         cookIDFromPayload(rec.Payload),
		CorrelationID:  rec.Correlation,
		ProcessingPath: "queue-publish",
	}.Attributes()...)

	// A stop does not cut off an attempt under way (#851): the message may
	// already be at IoT Hub, and abandoning the wait for its acknowledgement
	// would leave the record on disk to be published, and stored, again. Only
	// the publish timeout or the Publisher ends it. WithoutCancel keeps the
	// span and the other values.
	timeoutCtx, cancel := clock.WithTimeout(context.WithoutCancel(publishCtx), o.opts.Clock, o.opts.PublishTimeout)
	done := o.opts.Metrics.Start(telemetry.OpPublish)
	err := p.PublishTelemetry(timeoutCtx, rec.Payload, props)
	done(err)
	cancel()
	if err != nil {
		// Logged before the span ends, so the line joins its trace.
		logrus.WithContext(publishCtx).WithError(err).
			WithField("messageId", messageID).
			Warn("publisher: PublishTelemetry failed, will retry")
	}
	return err
}

// cookIDFromPayload reads the cookId from a rendered TemperatureReading for
// the cook.id span dimension: "" when absent, null or unparseable.
func cookIDFromPayload(payload json.RawMessage) string {
	var reading struct {
		CookID *string `json:"cookId"`
	}
	if err := json.Unmarshal(payload, &reading); err != nil {
		return ""
	}
	return derefOrEmpty(reading.CookID)
}

func derefOrEmpty(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}
