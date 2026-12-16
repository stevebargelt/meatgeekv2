// Package controller is the Device controller's probe loop without the
// hardware: Sample reads every Port's ADC count into its window, and Window
// turns each window into a temperature, stores it for get_status and shows it
// on the displays. main.go runs Sample every 10 ms and Window every 5 s, with
// the MCP3008 as Read and the displays that answered; tests run it with
// fakes (#1006).
package controller

import (
	"log/slog"
	"math"
	"strconv"
	"time"

	queue "github.com/stevebargelt/meatgeekv2/apps/device-controller/goqueue"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/deviceapi"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/display"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/logging"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/rtd"
)

// main.go runs Sample every SampleEvery and Window every WindowEvery. They
// are plain nanosecond literals: a constant expression never shows in Go's
// coverage, so Gremlins would report its mutants as uncovered;
// TestController_Schedule pins both.
const (
	SampleEvery time.Duration = 10_000_000    // 10 ms
	WindowEvery time.Duration = 5_000_000_000 // 5 s
)

// windowSize is how many samples a Port's window holds (1 s at SampleEvery).
const windowSize = 100

// Config is what the loop needs.
type Config struct {
	Divider rtd.Divider
	// Read returns one Port's ADC count.
	Read     func(port int) (int, error)
	Store    *deviceapi.Store
	Displays *display.Displays
	// Unit is the unit the displays show temperatures in (the Device's
	// temperatureUnit, #1009); readings stay in Fahrenheit everywhere else.
	Unit func() display.UnitState
	Log  *slog.Logger
	Now  func() time.Time
}

// RTD is one Port's Resistance Temperature Detector.
type RTD struct {
	title           string
	channel         int
	resistanceQueue *queue.Queue
	tempCorrection  float64
	temp            float64 // Fahrenheit, corrected; NaN when the probe has no reading
}

// Controller is the probe loop.
type Controller struct {
	cfg  Config
	rtds []*RTD
}

// New makes the loop with every Port at no reading.
func New(cfg Config) *Controller {
	c := &Controller{cfg: cfg}
	for i := 0; i < rtd.Ports; i++ {
		c.rtds = append(c.rtds, &RTD{
			title:           "Food" + strconv.Itoa(i),
			channel:         i,
			resistanceQueue: queue.New(windowSize),
			temp:            math.NaN(),
			tempCorrection:  cfg.Divider.Correction(i),
		})
	}
	c.rtds[0].title = "Smoker"
	return c
}

// Sample reads each Port once into its window.
func (c *Controller) Sample() {
	for _, probe := range c.rtds {
		result, err := c.cfg.Read(probe.channel)
		if err != nil {
			c.cfg.Log.Error("ADC read failed", "port", probe.channel, logging.Err(err))
		}
		// A rail count (0 or 1023) converts to 0, which makes the whole
		// window "no reading" (see rtd.Divider.Resistance).
		_ = probe.resistanceQueue.Push(c.cfg.Divider.Resistance(result))
	}
}

// Window evaluates each Port's window, stores the temperatures for
// get_status and shows them on the displays.
func (c *Controller) Window() {
	window := make([]any, 0, len(c.rtds))
	var readings display.Readings
	for i, probe := range c.rtds {
		// A window gives a temperature only if every sample is a plausible
		// probe resistance; otherwise the probe has no reading (NaN: null in
		// get_status, "unplg" or "---" on the displays). The previous value
		// is never kept (HAR-151).
		probe.temp = rtd.Reading(rtd.Samples(probe.resistanceQueue.Values()), probe.tempCorrection)
		readings[i] = probe.temp
		window = append(window, slog.Group(probe.title,
			logging.Number("resAverageQueue", probe.resistanceQueue.Average()),
			logging.Number("temp", probe.temp)))
	}
	// One line per window for all five Ports: {"Smoker":{"resAverageQueue":…,"temp":…},"Food1":…}.
	c.cfg.Log.Info("probe window", window...)
	c.cfg.Store.Update(func(s *deviceapi.Status) {
		s.Temps.SmokerTemp = readings[0]
		s.Temps.Food1Temp = readings[1]
		s.Temps.Food2Temp = readings[2]
		s.Temps.Food3Temp = readings[3]
		s.Temps.Food4Temp = readings[4]
		s.CurrentTime = c.cfg.Now()
	})
	c.cfg.Displays.Show(c.cfg.Unit(), readings)
}
