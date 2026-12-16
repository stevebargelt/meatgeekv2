// Package unitsync tells the device-controller the Device's temperature unit
// (#1009). The API writes it to the twin's desired temperatureUnit (the
// contract's TemperatureUnit, "fahrenheit" or "celsius"); the twin worker
// hands it to a Forwarder, which POSTs it to the controller's
// set_temperature_unit command, so the Device's displays show it.
//
// The controller may start after the pusher, or restart, so a unit the
// controller has not confirmed is sent again after a backoff (1 s, doubling to
// 30 s) until it answers. A newer unit replaces one still waiting and is sent
// at once. A unit the controller already confirmed is told again every
// Refresh, because a controller restarted on its own (systemd restarts it on
// failure) shows its saved unit as "last known" until told; one that does not
// confirm it then is retried with the backoff.
package unitsync

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/sirupsen/logrus"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/await"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock"
)

// CommandPath is the controller's set_temperature_unit command, relative to
// its URL (DEVICE_URL).
const CommandPath = "/api/robots/MeatGeekBot/commands/set_temperature_unit"

// The retry backoff while the controller does not confirm the unit.
const (
	MinBackoff = time.Second
	MaxBackoff = 30 * time.Second
)

// Refresh is how often a confirmed unit is told again, so a controller that
// restarted shows it as told at the next refresh. The controller does not
// rewrite its saved file, nor log, for the unit it already shows.
const Refresh = time.Minute

// requestTimeout bounds one POST, like the collector's poll.
const requestTimeout = 10 * time.Second

// Forwarder sends the Device's temperature unit to the controller. Desired is
// safe for concurrent use; Run is its single sender. It is an await.Source:
// it signals after each attempt, so a test can wait for one.
type Forwarder struct {
	url    string
	client *http.Client
	clock  clock.Clock

	mu   sync.Mutex
	want string // the newest valid unit from the twin; "" before any
	told string // the unit the controller confirmed and has not failed since; "" before any

	wake chan struct{} // capacity 1
	sig  await.Signal
}

// New returns a Forwarder for the controller at deviceURL (DEVICE_URL, for
// example http://localhost:3000). clk times the retry backoff.
func New(deviceURL string, clk clock.Clock) *Forwarder {
	return &Forwarder{
		url:    strings.TrimRight(deviceURL, "/") + CommandPath,
		client: &http.Client{Timeout: requestTimeout},
		clock:  clk,
		wake:   make(chan struct{}, 1),
	}
}

// Desired is the unit the twin names. A value other than "fahrenheit" or
// "celsius" is logged and ignored, so the controller keeps the unit it has.
// Implements iothub.UnitSink.
func (f *Forwarder) Desired(unit string) {
	if unit != "fahrenheit" && unit != "celsius" {
		logrus.WithField("temperatureUnit", unit).Warn("unitsync: the twin's desired temperatureUnit is not fahrenheit or celsius; the displays keep their unit")
		return
	}
	// The wake-up is queued under the lock, with the unit (#1019): pending
	// spends it under the same lock, so one left after pending is for a newer
	// unit.
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.want == unit {
		return
	}
	f.want = unit
	select {
	case f.wake <- struct{}{}:
	default:
	}
}

// Wanted is the newest valid unit the twin named, "" before any.
func (f *Forwarder) Wanted() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.want
}

// Told is the unit the controller confirmed, "" before any and after a
// refresh of it failed.
func (f *Forwarder) Told() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.told
}

// Changed implements await.Source.
func (f *Forwarder) Changed() <-chan struct{} { return f.sig.Changed() }

// pending is the unit to send, when the controller has not confirmed it. It
// spends the wake-up queued for that unit, under the lock Desired queues it
// under, so a wake-up queued after pending returns is for a newer unit
// (#1019).
func (f *Forwarder) pending() (string, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	select {
	case <-f.wake:
	default:
	}
	return f.want, f.want != "" && f.want != f.told
}

// Run sends each new unit until the controller confirms it. It returns when
// ctx is done.
func (f *Forwarder) Run(ctx context.Context) {
	backoff := MinBackoff
	for {
		// pending spends the wake-up of the unit it reads; one that arrives
		// after this is for a newer unit.
		unit, ok := f.pending()
		if !ok && unit == "" {
			select {
			case <-ctx.Done():
				return
			case <-f.wake:
				continue
			}
		}
		if !ok {
			// Confirmed: tell it again after Refresh, in case the controller
			// restarted since.
			refresh := f.clock.NewTimer(Refresh)
			select {
			case <-ctx.Done():
				refresh.Stop()
				return
			case <-f.wake:
				refresh.Stop()
				continue
			case <-refresh.C():
			}
		}
		err := f.send(ctx, unit)
		if err == nil {
			f.mu.Lock()
			first := f.told != unit
			f.told = unit
			f.mu.Unlock()
			backoff = MinBackoff
			if first {
				logrus.WithField("temperatureUnit", unit).Info("unitsync: the controller shows the Device's temperature unit")
			}
			f.sig.Notify()
			continue
		}
		if ctx.Err() != nil {
			return
		}
		// Not confirmed now, whatever was before: the controller may have
		// restarted, so retry with the backoff rather than the refresh.
		f.mu.Lock()
		if f.told == unit {
			f.told = ""
		}
		f.mu.Unlock()
		logrus.WithError(err).WithFields(logrus.Fields{"temperatureUnit": unit, "retryIn": backoff.String()}).
			Warn("unitsync: the controller did not take the temperature unit; retrying")
		f.sig.Notify()
		timer := f.clock.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C():
			backoff = min(backoff*2, MaxBackoff)
		case <-f.wake:
			// A newer unit: send it now, with the backoff started again.
			timer.Stop()
			backoff = MinBackoff
		}
	}
}

// commandResponse is gobot's {"result": "<JSON string>"} envelope.
type commandResponse struct {
	Result string `json:"result"`
}

// send POSTs {"temperatureUnit": unit} and checks the controller's answer
// names it. A "saved":false answer counts: the displays show it, only the
// controller's copy for its next start failed (the controller logs that).
func (f *Forwarder) send(ctx context.Context, unit string) error {
	body, _ := json.Marshal(map[string]string{"temperatureUnit": unit}) // a map of strings always marshals
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, f.url, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("build request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := f.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if err != nil {
		return fmt.Errorf("read answer: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("status %d: %s", resp.StatusCode, raw)
	}
	var env commandResponse
	if err := json.Unmarshal(raw, &env); err != nil {
		return fmt.Errorf("decode answer %s: %w", raw, err)
	}
	var result struct {
		TemperatureUnit string `json:"temperatureUnit"`
		Error           string `json:"error"`
	}
	if err := json.Unmarshal([]byte(env.Result), &result); err != nil {
		return fmt.Errorf("decode result %q: %w", env.Result, err)
	}
	if result.Error != "" {
		return errors.New("controller: " + result.Error)
	}
	if result.TemperatureUnit != unit {
		return fmt.Errorf("controller answered %q, want temperatureUnit %s", env.Result, unit)
	}
	return nil
}
