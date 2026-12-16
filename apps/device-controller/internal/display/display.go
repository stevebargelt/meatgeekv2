// Package display shows the five Ports' temperatures on whichever displays
// answer: the 2.42" SSD1309 OLED on the HAT's I2C header J8, the 20 × 4 LCD,
// both, or neither. A display is never needed to run: one that is missing,
// or that stops answering, is logged once and the controller carries on
// reading probes (#1006).
//
// The hardware sits behind OLEDDevice and LCDDevice, so tests run the whole
// package with fakes; main.go adds only the drivers.
package display

import (
	"log/slog"
	"slices"
	"time"

	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/logging"
)

// Readings is the five Ports in Fahrenheit, Smoker first, then Food 1 to 4;
// NaN is a Port with no reading.
type Readings [5]float64

// A Screen is one display: Text says what it shows for a set of readings, and
// Draw puts that text on the hardware.
type Screen interface {
	Name() string
	Open() error
	Text(r Readings, now time.Time) []string
	Draw(lines []string) error
}

// MinInterval is the shortest time between two updates.
const MinInterval = time.Second

type slot struct {
	screen  Screen
	found   bool     // answered at start; a display that did not is never tried again
	open    bool     // answering now
	drawn   []string // what it shows now; nil forces the next draw
	stopped bool     // its loss was logged
}

// Displays drives the screens that answered at start.
type Displays struct {
	log   *slog.Logger
	now   func() time.Time
	slots []*slot
	last  time.Time
	shown bool
}

// Open opens each screen, logging one line for each: found, or not found
// (not an error: the controller runs with no display). It never fails.
func Open(log *slog.Logger, now func() time.Time, screens ...Screen) *Displays {
	d := &Displays{log: log, now: now}
	for _, s := range screens {
		sl := &slot{screen: s}
		if err := s.Open(); err != nil {
			log.Info("display not found; running without it", "display", s.Name(), logging.Err(err))
		} else {
			sl.found, sl.open = true, true
			log.Info("display found", "display", s.Name())
		}
		d.slots = append(d.slots, sl)
	}
	return d
}

// Show puts r on every display found at start, at most once per MinInterval
// and, per display, only when its text changed. A display that stops
// answering is logged once and opened again on each later update; when it
// answers again that is logged once and the frame redrawn.
func (d *Displays) Show(r Readings) {
	now := d.now()
	if d.shown && now.Sub(d.last) < MinInterval {
		return
	}
	d.shown, d.last = true, now
	for _, sl := range d.slots {
		d.showOn(sl, r, now)
	}
}

func (d *Displays) showOn(sl *slot, r Readings, now time.Time) {
	if !sl.found {
		return
	}
	if !sl.open {
		if err := sl.screen.Open(); err != nil {
			return
		}
		sl.open, sl.drawn = true, nil
	}
	text := sl.screen.Text(r, now)
	if sl.drawn != nil && slices.Equal(text, sl.drawn) {
		return
	}
	if err := sl.screen.Draw(text); err != nil {
		sl.open, sl.drawn = false, nil
		if !sl.stopped {
			sl.stopped = true
			d.log.Warn("display stopped answering; still reading probes", "display", sl.screen.Name(), logging.Err(err))
		}
		return
	}
	sl.drawn = text
	if sl.stopped {
		sl.stopped = false
		d.log.Info("display answering again", "display", sl.screen.Name())
	}
}
