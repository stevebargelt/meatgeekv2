package iothub

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
	"github.com/sirupsen/logrus"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/claim"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry"
)

// Device twin over the telemetry MQTT connection (HAR-58).
//
// The active cook is device state: the API writes it into the twin's desired
// properties and the device applies it. A twin persists, so a device that was
// offline when the cook started gets it on the GET it makes after connecting.
//
// Contract (decided in goal HAR-55):
//
//	desired  (API writes):    activeCookId, correlationId (string, or absent/null = none), $version
//	                          cookUpdatedAt (RFC 3339 UTC, when the API wrote the two above; HAR-152)
//	reported (device writes): activeCookId, correlationId (string or null), appliedDesiredVersion
//
// With WithClaim (DPS mode, goal HAR-130) the twin also carries the claim:
//
//	desired  (API writes):    claimGeneration (decimal string, absent = "0"), claimConsumedCodeHash, claimClaimantHash
//	reported (device writes): claimCodeHash, claimExpiresAt (RFC 3339 UTC), claimGeneration (decimal string)
//
// With WithUnitTwin the device also reads the Device's temperature unit
// (#1009), which only its displays use:
//
//	desired  (API writes):    temperatureUnit ("fahrenheit" or "celsius"; absent until the API first writes it)
//
// The claim properties ride in the same reported patch as the cook ones, so
// neither kind of patch ever drops the other's. The device never reads
// claimClaimantHash, so it can never log it.
//
// IoT Hub allows one MQTT connection per device id, so the twin shares the
// AzureClient's connection; it never dials its own.
const (
	TwinDesiredActiveCookID  = "activeCookId"
	TwinDesiredCorrelationID = "correlationId"
	// TwinDesiredCookUpdatedAt is when the API wrote activeCookId and
	// correlationId (HAR-152). Only the apply lag reads it.
	TwinDesiredCookUpdatedAt = "cookUpdatedAt"
	TwinReportedAppliedVer   = "appliedDesiredVersion"
	// TwinDesiredTemperatureUnit is the Device's temperature unit (#1009),
	// handed to the UnitSink.
	TwinDesiredTemperatureUnit = "temperatureUnit"

	twinResponseFilter     = "$iothub/twin/res/#"
	twinDesiredPatchFilter = "$iothub/twin/PATCH/properties/desired/#"

	twinResponsePrefix     = "$iothub/twin/res/"
	twinDesiredPatchPrefix = "$iothub/twin/PATCH/properties/desired/"
	twinGetTopicPrefix     = "$iothub/twin/GET/?$rid="
	twinReportTopicPrefix  = "$iothub/twin/PATCH/properties/reported/?$rid="

	defaultTwinTimeout = 30 * time.Second
	// twinPatchBuffer is how many desired patches may wait while the twin
	// worker is busy (e.g. mid-GET). On overflow the worker re-GETs instead.
	twinPatchBuffer = 64
)

// CookState is where the twin's desired cook lands. *cooksession.Store
// implements it (persisted on the Pi, in memory for simdevice).
//
// ApplyDesired must apply all three values or none: an error means the state
// is unchanged, and the twin does not report.
type CookState interface {
	AppliedDesired() (activeCookID, correlationID *string, version int64)
	ApplyDesired(activeCookID, correlationID *string, version int64) error
}

// ClaimState is the device's claim code. *claim.Device implements it. Sync
// applies the claim rule and returns the claim properties to report (ok false:
// none); it stores a new code before it returns its hash.
type ClaimState interface {
	Sync(desired claim.Desired, start bool) (rep claim.Reported, ok bool, err error)
}

// UnitSink is where the twin's desired temperatureUnit goes (#1009).
// *unitsync.Forwarder implements it. Desired must not block: the twin worker
// calls it on every full read that names a unit and every patch that does.
type UnitSink interface {
	Desired(unit string)
}

// TwinDesired is the desired section of a twin as the device reads it.
type TwinDesired struct {
	ActiveCookID  *string `json:"activeCookId"`
	CorrelationID *string `json:"correlationId"`
	Version       int64   `json:"$version"`
}

// TwinReported is the reported section of a twin. AppliedDesiredVersion is nil
// when the device has never reported.
type TwinReported struct {
	ActiveCookID          *string `json:"activeCookId"`
	CorrelationID         *string `json:"correlationId"`
	AppliedDesiredVersion *int64  `json:"appliedDesiredVersion"`
}

// Twin is one full twin document as returned by a GET.
type Twin struct {
	Desired  TwinDesired  `json:"desired"`
	Reported TwinReported `json:"reported"`
}

// reportedPatch is the body the device publishes after applying desired state.
// All three fields are always sent; nil ids go out as null.
//
// The claim fields are sent only with WithClaim (dpsmode.NewClient sets it).
type reportedPatch struct {
	ActiveCookID          *string `json:"activeCookId"`
	CorrelationID         *string `json:"correlationId"`
	AppliedDesiredVersion int64   `json:"appliedDesiredVersion"`

	ClaimCodeHash   string `json:"claimCodeHash,omitempty"`
	ClaimExpiresAt  string `json:"claimExpiresAt,omitempty"`
	ClaimGeneration string `json:"claimGeneration,omitempty"`
}

// twinConn is one MQTT connection as the twin worker sees it. lost closes when
// that connection drops or is replaced, so in-flight requests stop waiting.
type twinConn struct {
	client mqtt.Client
	lost   <-chan struct{}
}

type twinResponse struct {
	status  int
	payload []byte
}

type twinPatch struct {
	version int64
	payload []byte
}

// twin is the device-twin worker. A single goroutine (run) applies the GET on
// each connect and every desired patch, so state transitions never race.
// paho delivers messages to onMessage, which only hands them off: with paho's
// default ordered routing, a handler must not block or publish.
type twin struct {
	state   CookState
	timeout time.Duration
	clock   clock.Clock

	conns    chan twinConn  // latest connection wins; capacity 1
	patches  chan twinPatch // capacity twinPatchBuffer
	overflow atomic.Bool    // a patch was dropped; re-GET

	rid atomic.Uint64

	mu      sync.Mutex
	pending map[string]chan twinResponse
	current twinConn
	lastErr error

	// claims is the claim code (nil without WithClaim). claimDesired is the
	// last desired claim properties the worker read, valid once claimKnown;
	// claimStarted is set once the process's first claim report succeeded
	// (Decide's start rule applies until then). The worker goroutine alone
	// touches these three.
	claims       ClaimState
	claimDesired claim.Desired
	claimKnown   bool
	claimStarted bool

	// metrics counts and times each apply (nil without WithMetrics).
	metrics *telemetry.Metrics

	// units gets the desired temperatureUnit (nil without WithUnitTwin).
	units UnitSink

	syncedOnce sync.Once
	synced     chan struct{} // closed after the first GET applied and reported
	// syncedLag is the apply lag of that first GET. Written once, before
	// synced closes, so a reader that saw synced closed may read it.
	syncedLag applyLag

	// observe, when a test sets it before Start, is told each twinEvent so the
	// test can wait for the worker instead of guessing. Production leaves it
	// nil.
	observe func(twinEvent)
}

// twinEvent is a step of the twin worker a test may wait for.
type twinEvent int

const (
	// twinAwaitingResponse: a request is published and the worker now waits
	// for IoT Hub's response, under its response timer.
	twinAwaitingResponse twinEvent = iota + 1
	// twinFailed: a sync step failed and lastErr holds why.
	twinFailed
)

func (t *twin) notify(e twinEvent) {
	if t.observe != nil {
		t.observe(e)
	}
}

func newTwin(state CookState, timeout time.Duration, clk clock.Clock) *twin {
	return &twin{
		state:   state,
		timeout: timeout,
		clock:   clk,
		conns:   make(chan twinConn, 1),
		patches: make(chan twinPatch, twinPatchBuffer),
		pending: make(map[string]chan twinResponse),
		synced:  make(chan struct{}),
	}
}

// connected hands a freshly connected client to the worker. Called by the
// AzureClient (under its mutex, so there is one sender) after every CONNECT.
// It never blocks: an older connection still waiting is replaced.
func (t *twin) connected(c twinConn) {
	for {
		select {
		case t.conns <- c:
			return
		default:
			select {
			case <-t.conns:
			default:
			}
		}
	}
}

// run is the worker loop. It returns when ctx is done.
func (t *twin) run(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case c := <-t.conns:
			t.mu.Lock()
			t.current = c
			t.mu.Unlock()
			t.onConnect(ctx, c)
		case p := <-t.patches:
			t.onPatch(ctx, p)
		}
		if t.overflow.Swap(false) {
			logrus.Warn("iothub twin: desired patch buffer overflowed, re-reading the twin")
			t.fullSync(ctx, t.conn())
		}
	}
}

func (t *twin) conn() twinConn {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.current
}

// onConnect re-establishes the twin subscriptions (CleanSession=true, so none
// survive a reconnect) and then reads the whole twin.
func (t *twin) onConnect(ctx context.Context, c twinConn) {
	err := t.send(ctx, c.lost, func() mqtt.Token {
		return c.client.SubscribeMultiple(map[string]byte{
			twinResponseFilter:     0,
			twinDesiredPatchFilter: 0,
		}, t.onMessage)
	})
	if err != nil {
		t.fail(fmt.Errorf("subscribe to twin topics: %w", err))
		return
	}
	t.fullSync(ctx, c)
}

// fullSync GETs the twin and applies its whole desired section. The GET is
// authoritative: its version replaces the applied one even when lower (a
// device re-created on the hub starts its twin versions again).
func (t *twin) fullSync(ctx context.Context, c twinConn) {
	if c.client == nil {
		return
	}
	resp, err := t.request(ctx, c, twinGetTopicPrefix, nil)
	if err != nil {
		t.fail(fmt.Errorf("twin GET: %w", err))
		return
	}
	if !is2xx(resp.status) {
		t.fail(fmt.Errorf("twin GET: status %d: %s", resp.status, truncate(resp.payload)))
		return
	}
	var doc struct {
		Desired map[string]json.RawMessage `json:"desired"`
	}
	if err := json.Unmarshal(resp.payload, &doc); err != nil {
		t.fail(fmt.Errorf("twin GET: decode response: %w", err))
		return
	}
	version, err := desiredVersion(doc.Desired)
	if err != nil {
		t.fail(fmt.Errorf("twin GET: %w", err))
		return
	}
	cook := desiredString(doc.Desired, TwinDesiredActiveCookID, nil)
	corr := desiredString(doc.Desired, TwinDesiredCorrelationID, nil)
	// The GET carries every property, so only the cook properties whose value
	// differs from the applied one count as changed for the apply lag.
	prevCook, prevCorr, _ := t.state.AppliedDesired()
	var changed []string
	if !sameString(cook, prevCook) {
		changed = append(changed, TwinDesiredActiveCookID)
	}
	if !sameString(corr, prevCorr) {
		changed = append(changed, TwinDesiredCorrelationID)
	}
	lag := newApplyLag(doc.Desired, changed, t.clock.Now())
	t.passUnit(doc.Desired)
	if t.claims != nil {
		// The GET is authoritative: absent claim properties are the defaults.
		t.claimDesired = desiredClaim(doc.Desired, claim.Desired{})
		t.claimKnown = true
	}
	if t.apply(ctx, c, cook, corr, version, "get", lag) {
		t.syncedOnce.Do(func() {
			t.syncedLag = lag
			close(t.synced)
		})
	}
}

// onPatch applies one desired patch. Only a version newer than the applied
// one counts; a version that skips ahead means a patch was missed, so the
// worker re-reads the whole twin rather than merge onto a stale base.
func (t *twin) onPatch(ctx context.Context, p twinPatch) {
	cook, corr, applied := t.state.AppliedDesired()
	log := logrus.WithFields(logrus.Fields{"patchVersion": p.version, "appliedVersion": applied})
	switch {
	case p.version <= applied:
		log.Debug("iothub twin: ignoring desired patch that is not newer than the applied version")
		return
	case p.version > applied+1:
		log.Info("iothub twin: desired version skipped ahead, re-reading the twin")
		t.fullSync(ctx, t.conn())
		return
	}

	var patch map[string]json.RawMessage
	if err := json.Unmarshal(p.payload, &patch); err != nil {
		log.WithError(err).Warn("iothub twin: undecodable desired patch, re-reading the twin")
		t.fullSync(ctx, t.conn())
		return
	}
	t.passUnit(patch)
	if t.claims != nil {
		if !t.claimKnown {
			// No GET has succeeded yet, so there is no base to merge the
			// patch's claim properties onto.
			log.Info("iothub twin: desired patch before the first twin read, re-reading the twin")
			t.fullSync(ctx, t.conn())
			return
		}
		t.claimDesired = desiredClaim(patch, t.claimDesired)
	}
	cook = desiredString(patch, TwinDesiredActiveCookID, cook)
	corr = desiredString(patch, TwinDesiredCorrelationID, corr)
	// A patch carries only what the API wrote, so its cook properties are the
	// changed ones.
	var changed []string
	for _, key := range []string{TwinDesiredActiveCookID, TwinDesiredCorrelationID} {
		if _, ok := patch[key]; ok {
			changed = append(changed, key)
		}
	}
	lag := newApplyLag(patch, changed, t.clock.Now())
	t.apply(ctx, t.conn(), cook, corr, p.version, "patch", lag)
}

// passUnit hands a desired section's or patch's temperatureUnit to the
// UnitSink. Absent or null tells it nothing, so the displays keep the unit they
// have; a value that is not a string is logged and dropped.
func (t *twin) passUnit(props map[string]json.RawMessage) {
	if t.units == nil {
		return
	}
	raw, ok := props[TwinDesiredTemperatureUnit]
	if !ok || string(raw) == "null" {
		return
	}
	var unit string
	if err := json.Unmarshal(raw, &unit); err != nil {
		logrus.WithField("property", TwinDesiredTemperatureUnit).Warn("iothub twin: desired property is not a string, ignoring it")
		return
	}
	t.units.Desired(unit)
}

// apply stores the desired values and reports them. It returns true when both
// succeeded. A failed report is retried by the GET on the next connect.
//
// With a claim, it first applies the claim rule to t.claimDesired (which may
// mint and store a new code) and puts the claim properties in the same
// report. A claim failure is logged and the report goes out with what the
// claim file still holds, so the cook is never held up by the claim.
//
// lag, when known, adds desiredUpdatedAt and applyLagMs to the log line.
//
// Each call is one twin apply Operation in the RED metrics (WithMetrics):
// an error when either step failed.
func (t *twin) apply(ctx context.Context, c twinConn, cook, corr *string, version int64, source string, lag applyLag) bool {
	done := func(error) {}
	if t.metrics != nil {
		done = t.metrics.Start(telemetry.OpTwinApply)
	}
	err := t.applyAndReport(ctx, c, cook, corr, version, source, lag)
	done(err)
	if err != nil {
		t.fail(err)
		return false
	}
	return true
}

// applyAndReport is apply without the metrics and the failure bookkeeping.
func (t *twin) applyAndReport(ctx context.Context, c twinConn, cook, corr *string, version int64, source string, lag applyLag) error {
	if err := t.state.ApplyDesired(cook, corr, version); err != nil {
		return fmt.Errorf("apply desired version %d: %w", version, err)
	}
	patch := reportedPatch{ActiveCookID: cook, CorrelationID: corr, AppliedDesiredVersion: version}
	hasClaim := false
	if t.claims != nil {
		rep, ok, err := t.claims.Sync(t.claimDesired, !t.claimStarted)
		if err != nil {
			logrus.WithError(err).Warn("iothub twin: claim code sync failed; it is retried on the next twin sync")
		}
		if ok {
			patch.ClaimCodeHash, patch.ClaimExpiresAt, patch.ClaimGeneration = rep.CodeHash, rep.ExpiresAt, rep.Generation
			hasClaim = err == nil
		}
	}
	body, err := json.Marshal(patch)
	if err != nil {
		return fmt.Errorf("encode reported patch: %w", err)
	}
	resp, err := t.request(ctx, c, twinReportTopicPrefix, body)
	if err != nil {
		return fmt.Errorf("report applied version %d: %w", version, err)
	}
	if !is2xx(resp.status) {
		return fmt.Errorf("report applied version %d: status %d: %s", version, resp.status, truncate(resp.payload))
	}
	if hasClaim {
		t.claimStarted = true
	}
	fields := logrus.Fields{
		"source":                source,
		"appliedDesiredVersion": version,
		"cookId":                derefOr(cook, ""),
	}
	if patch.ClaimGeneration != "" {
		fields["claimGeneration"] = patch.ClaimGeneration
	}
	lag.addTo(fields)
	logrus.WithFields(fields).Info(twinAppliedLogMessage)
	return nil
}

// twinAppliedLogMessage is the line logged after a desired apply is reported.
// docs/devices/runbook.md ("Measuring latency") greps for its applyLagMs.
const twinAppliedLogMessage = "iothub twin: applied and reported desired properties"

// applyLag is how long a desired cook change took to reach the device
// (HAR-150): from the time the API wrote the cook to the device's clock when it
// received the patch or GET. On a GET after a reconnect it includes the time
// the device was offline; the log's source field tells the two apart. The zero
// value means unknown, and adds no fields.
//
// The write time is desired.cookUpdatedAt, which the API stamps on every cook
// PATCH (HAR-152). A desired patch IoT Hub delivers over MQTT carries only the
// changed properties and $version, never $metadata, so cookUpdatedAt is the
// only write time a live cook change brings. Without it (a twin the API wrote
// before HAR-152) the lag falls back to IoT Hub's
// $metadata.<property>.$lastUpdated, which only a full GET carries.
type applyLag struct {
	updatedAt time.Time
	lag       time.Duration
}

// newApplyLag measures the lag of a cook change whose changed cook properties
// are keys, in a desired section or patch: from its cookUpdatedAt, else from
// the latest $metadata.<key>.$lastUpdated among keys. Without keys, or without
// a parseable time from either source, it returns the zero applyLag: the
// measurement is skipped, never the apply.
func newApplyLag(desired map[string]json.RawMessage, keys []string, now time.Time) applyLag {
	if len(keys) == 0 {
		return applyLag{}
	}
	if at, ok := cookUpdatedAt(desired); ok {
		return applyLag{updatedAt: at, lag: now.Sub(at)}
	}
	latest := metadataUpdatedAt(desired, keys)
	if latest.IsZero() {
		return applyLag{}
	}
	return applyLag{updatedAt: latest, lag: now.Sub(latest)}
}

// cookUpdatedAt reads desired.cookUpdatedAt, when it is an RFC 3339 string.
func cookUpdatedAt(desired map[string]json.RawMessage) (time.Time, bool) {
	raw, ok := desired[TwinDesiredCookUpdatedAt]
	if !ok {
		return time.Time{}, false
	}
	var s string
	if json.Unmarshal(raw, &s) != nil {
		return time.Time{}, false
	}
	at, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return time.Time{}, false
	}
	return at, true
}

// metadataUpdatedAt is the latest $metadata.<key>.$lastUpdated among keys, or
// the zero time when there is none.
func metadataUpdatedAt(desired map[string]json.RawMessage, keys []string) time.Time {
	var metadata map[string]json.RawMessage
	if raw, ok := desired["$metadata"]; !ok || json.Unmarshal(raw, &metadata) != nil {
		return time.Time{}
	}
	var latest time.Time
	for _, key := range keys {
		var prop struct {
			LastUpdated string `json:"$lastUpdated"`
		}
		raw, ok := metadata[key]
		if !ok || json.Unmarshal(raw, &prop) != nil {
			continue
		}
		at, err := time.Parse(time.RFC3339Nano, prop.LastUpdated)
		if err != nil {
			continue
		}
		if at.After(latest) {
			latest = at
		}
	}
	return latest
}

// addTo adds desiredUpdatedAt (RFC 3339, UTC) and applyLagMs to fields when
// the lag is known.
func (l applyLag) addTo(fields logrus.Fields) {
	if l.updatedAt.IsZero() {
		return
	}
	fields["desiredUpdatedAt"] = l.updatedAt.UTC().Format(time.RFC3339Nano)
	fields["applyLagMs"] = l.lag.Milliseconds()
}

func sameString(a, b *string) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

// request publishes a twin request with a fresh $rid and waits for the
// matching $iothub/twin/res/<status>/?$rid= response.
func (t *twin) request(ctx context.Context, c twinConn, topicPrefix string, body []byte) (twinResponse, error) {
	if c.client == nil {
		return twinResponse{}, errors.New("not connected")
	}
	rid := strconv.FormatUint(t.rid.Add(1), 10)
	ch := make(chan twinResponse, 1)
	t.mu.Lock()
	t.pending[rid] = ch
	t.mu.Unlock()
	defer func() {
		t.mu.Lock()
		delete(t.pending, rid)
		t.mu.Unlock()
	}()

	if body == nil {
		body = []byte{}
	}
	if err := t.send(ctx, c.lost, func() mqtt.Token { return c.client.Publish(topicPrefix+rid, 0, false, body) }); err != nil {
		return twinResponse{}, fmt.Errorf("publish: %w", err)
	}

	timer := t.clock.NewTimer(t.timeout)
	defer timer.Stop()
	t.notify(twinAwaitingResponse)
	select {
	case r := <-ch:
		return r, nil
	case <-timer.C():
		return twinResponse{}, fmt.Errorf("no response within %s", t.timeout)
	case <-c.lost:
		return twinResponse{}, errors.New("connection lost while waiting for the response")
	case <-ctx.Done():
		return twinResponse{}, ctx.Err()
	}
}

// onMessage is the paho handler for both twin subscriptions.
func (t *twin) onMessage(_ mqtt.Client, m mqtt.Message) {
	topic := m.Topic()
	switch {
	case strings.HasPrefix(topic, twinResponsePrefix):
		rest := strings.TrimPrefix(topic, twinResponsePrefix)
		statusStr, query, _ := strings.Cut(rest, "/")
		status, err := strconv.Atoi(statusStr)
		if err != nil {
			logrus.WithField("topic", topic).Warn("iothub twin: response topic has no status")
			return
		}
		rid := topicQuery(query).Get("$rid")
		t.mu.Lock()
		ch := t.pending[rid]
		delete(t.pending, rid)
		t.mu.Unlock()
		if ch == nil {
			logrus.WithField("topic", topic).Debug("iothub twin: response for no pending request")
			return
		}
		ch <- twinResponse{status: status, payload: append([]byte(nil), m.Payload()...)}

	case strings.HasPrefix(topic, twinDesiredPatchPrefix):
		v, err := strconv.ParseInt(topicQuery(strings.TrimPrefix(topic, twinDesiredPatchPrefix)).Get("$version"), 10, 64)
		if err != nil {
			logrus.WithField("topic", topic).Warn("iothub twin: desired patch without a $version, re-reading the twin")
			t.overflow.Store(true)
			t.wake()
			return
		}
		select {
		case t.patches <- twinPatch{version: v, payload: append([]byte(nil), m.Payload()...)}:
		default:
			t.overflow.Store(true)
		}
	}
}

// wake nudges the worker so it notices the overflow flag. A patch with an
// impossible version (0) is ignored by onPatch, so it does nothing else.
func (t *twin) wake() {
	select {
	case t.patches <- twinPatch{version: 0}:
	default:
	}
}

func (t *twin) fail(err error) {
	t.mu.Lock()
	t.lastErr = err
	t.mu.Unlock()
	logrus.WithError(err).Warn("iothub twin: sync failed; it is retried on the next connect")
	t.notify(twinFailed)
}

// noteErr records err as the last failure without logging it (the caller
// already has).
func (t *twin) noteErr(err error) {
	t.mu.Lock()
	t.lastErr = err
	t.mu.Unlock()
}

func (t *twin) lastError() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.lastErr
}

// get reads the whole twin over the current connection (simdevice's step 3).
func (t *twin) get(ctx context.Context) (Twin, error) {
	resp, err := t.request(ctx, t.conn(), twinGetTopicPrefix, nil)
	if err != nil {
		return Twin{}, err
	}
	if !is2xx(resp.status) {
		return Twin{}, fmt.Errorf("status %d: %s", resp.status, truncate(resp.payload))
	}
	var doc struct {
		Desired  map[string]json.RawMessage `json:"desired"`
		Reported map[string]json.RawMessage `json:"reported"`
	}
	if err := json.Unmarshal(resp.payload, &doc); err != nil {
		return Twin{}, fmt.Errorf("decode response: %w", err)
	}
	version, err := desiredVersion(doc.Desired)
	if err != nil {
		return Twin{}, err
	}
	out := Twin{
		Desired: TwinDesired{
			ActiveCookID:  desiredString(doc.Desired, TwinDesiredActiveCookID, nil),
			CorrelationID: desiredString(doc.Desired, TwinDesiredCorrelationID, nil),
			Version:       version,
		},
		Reported: TwinReported{
			ActiveCookID:  desiredString(doc.Reported, TwinDesiredActiveCookID, nil),
			CorrelationID: desiredString(doc.Reported, TwinDesiredCorrelationID, nil),
		},
	}
	if raw, ok := doc.Reported[TwinReportedAppliedVer]; ok {
		var v int64
		if json.Unmarshal(raw, &v) == nil {
			out.Reported.AppliedDesiredVersion = &v
		}
	}
	return out, nil
}

// desiredString reads one string property from a desired section or patch.
// Absent keeps prev; JSON null clears it. A value that is not a string is
// logged and treated as null.
func desiredString(props map[string]json.RawMessage, key string, prev *string) *string {
	raw, ok := props[key]
	if !ok {
		return prev
	}
	if string(raw) == "null" {
		return nil
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		logrus.WithField("property", key).Warn("iothub twin: desired property is not a string, treating it as null")
		return nil
	}
	return &s
}

// desiredClaim reads the desired claim properties from a desired section or
// patch onto prev: an absent property keeps prev's value, null clears it. A
// claimGeneration that is not a decimal string is logged (by name only) and
// keeps prev's. claimClaimantHash is never read.
func desiredClaim(props map[string]json.RawMessage, prev claim.Desired) claim.Desired {
	out := prev
	consumed := prev.ConsumedCodeHash
	out.ConsumedCodeHash = derefOr(desiredString(props, claim.DesiredConsumedCodeHash, &consumed), "")
	raw, ok := props[claim.Generation]
	switch {
	case !ok:
	case string(raw) == "null":
		out.Generation = 0
	default:
		var s string
		g, err := int64(0), json.Unmarshal(raw, &s)
		if err == nil {
			g, err = strconv.ParseInt(s, 10, 64)
		}
		if err != nil || g < 0 {
			logrus.WithField("property", claim.Generation).Warn("iothub twin: desired property is not a non-negative decimal string, keeping the previous value")
			break
		}
		out.Generation = g
	}
	return out
}

func desiredVersion(desired map[string]json.RawMessage) (int64, error) {
	raw, ok := desired["$version"]
	if !ok {
		return 0, errors.New("desired section has no $version")
	}
	var v int64
	if err := json.Unmarshal(raw, &v); err != nil {
		return 0, fmt.Errorf("desired $version: %w", err)
	}
	return v, nil
}

// topicQuery parses the `?$rid=1&$version=2` tail of a twin topic.
func topicQuery(s string) url.Values {
	v, _ := url.ParseQuery(strings.TrimPrefix(s, "?"))
	return v
}

// send makes a paho call (Publish or Subscribe) and waits for its token, the
// twin timeout, a lost connection or ctx. The call runs on its own goroutine:
// paho blocks in it for up to its WriteTimeout (30s) when the connection drops
// between its connected check and the hand-off to its writer, and the worker
// must not wait that out while a new connection is ready. An abandoned call
// returns on paho's own timeout.
func (t *twin) send(ctx context.Context, lost <-chan struct{}, call func() mqtt.Token) error {
	timer := t.clock.NewTimer(t.timeout)
	defer timer.Stop()
	called := make(chan mqtt.Token, 1)
	go func() { called <- call() }()
	var tok mqtt.Token
	select {
	case tok = <-called:
	case <-timer.C():
		return fmt.Errorf("timed out after %s", t.timeout)
	case <-lost:
		return errors.New("connection lost")
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case <-tok.Done():
		return tok.Error()
	case <-timer.C():
		return fmt.Errorf("timed out after %s", t.timeout)
	case <-lost:
		return errors.New("connection lost")
	case <-ctx.Done():
		return ctx.Err()
	}
}

func is2xx(status int) bool { return status >= 200 && status < 300 }

func truncate(b []byte) string {
	const max = 200
	if len(b) > max {
		return string(b[:max]) + "…"
	}
	return string(b)
}

func derefOr(p *string, def string) string {
	if p == nil {
		return def
	}
	return *p
}
