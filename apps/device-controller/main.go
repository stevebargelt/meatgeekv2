//go:build !testserver

package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"os"
	"time"

	dc_i2c "github.com/davecheney/i2c"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/controller"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/deviceapi"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/display"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/logging"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/redmetrics"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/rtd"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/telemetry"

	"go.opentelemetry.io/otel"

	// Updated to gobot.io/x/gobot/v2 for Go 1.25 compatibility
	"gobot.io/x/gobot/v2"
	gobot_i2c "gobot.io/x/gobot/v2/drivers/i2c"
	"gobot.io/x/gobot/v2/drivers/spi"
	"gobot.io/x/gobot/v2/platforms/raspi"
)

// smokerID is the smokerid get_status serves, and the device.id on telemetry
// when MEATGEEK_DEVICE_ID is not set.
const smokerID = "meatgeek3"

// smoker is the state the hardware loop writes and the HTTP commands read.
var smoker = deviceapi.NewStore(deviceapi.Status{
	SmokerID: smokerID,
	TTL:      259200,
	// No probe has a reading until its first window is evaluated.
	Temps: deviceapi.Temps{
		SmokerTemp: math.NaN(),
		Food1Temp:  math.NaN(),
		Food2Temp:  math.NaN(),
		Food3Temp:  math.NaN(),
		Food4Temp:  math.NaN(),
	},
})

func main() {
	// One JSON object per line on stdout, as data-pusher logs: journald keeps
	// it and the Device's collector ships it to Azure Monitor. A line logged
	// with a request's context carries its trace_id and span_id.
	logging.Setup(os.Stdout)

	// --divider says which side of the MCP3008 divider the Probe is on:
	// probe-low (the HAT, the default) or probe-high (the hand-wired Device).
	// internal/rtd owns the conversion and the per-Port corrections.
	dividerFlag := flag.String("divider", rtd.DefaultDivider.String(),
		"side of the divider the Probe is on: probe-low (the HAT) or probe-high (the hand-wired Device)")
	flag.Parse()
	divider, err := rtd.ParseDivider(*dividerFlag)
	if err != nil {
		fatal("--divider", err)
	}
	slog.Info("Starting MeatGeek controller", "divider", divider.String())

	// Re-add observability (MG-6). Telemetry is configured from the environment
	// (OTEL_EXPORTER_OTLP_ENDPOINT); an empty value runs a no-op exporter so
	// the controller works fully offline. device.id is the Device id
	// onboarding writes (MEATGEEK_DEVICE_ID), else the SmokerID.
	// The App Insights connection string lives only on the collector, which
	// fronts Azure Monitor; this edge service never reads it.
	deviceID := telemetry.DeviceIDFromEnv(smokerID)
	shutdownTelemetry, err := telemetry.Setup(context.Background(), telemetry.ConfigFromEnv(deviceID))
	check(err)
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := shutdownTelemetry(shutdownCtx); err != nil {
			slog.Warn("telemetry shutdown failed", logging.Err(err))
		}
	}()

	// RED metrics (#591): each HTTP request and each probe read, per Port,
	// tagged with the Device id, on the MeterProvider Setup installed.
	red, err := redmetrics.New(otel.GetMeterProvider(), deviceID, time.Now)
	check(err)

	manager := gobot.NewManager()

	// The HTTP surface (routes, commands, middleware) lives in
	// internal/deviceapi so it runs in tests without hardware (HAR-148). It
	// continues the W3C trace the data-pusher injects on get_status (MG-6),
	// answers a command request that has no body (the pusher's plain GET), and
	// turns a panic in any handler into a 500 instead of a dropped connection.
	handler := deviceapi.NewHandler(manager, deviceapi.Config{
		Tracer:  otel.Tracer("device-controller"),
		Debug:   true,
		Metrics: red,
	})
	go func() {
		server := &http.Server{
			Addr:              ":" + deviceapi.Port,
			Handler:           handler,
			ReadHeaderTimeout: 30 * time.Second,
		}
		slog.Info("Initializing API", "port", deviceapi.Port)
		fatal("API server stopped", server.ListenAndServe())
	}()

	a := raspi.NewAdaptor()
	adc := spi.NewMCP3008Driver(a)

	work := func() {
		// The displays open here, after the robot connected the adaptor's
		// I2C bus. Whichever answer are driven: the OLED on J8 (0x3C or
		// 0x3D), the LCD (0x27), both or neither; none is ever fatal (#1006).
		displays := display.Open(slog.Default(), time.Now,
			&display.OLED{Candidates: oledCandidates(a)},
			&display.LCD{Device: &lcdDevice{}})
		probes := controller.New(controller.Config{
			Divider: divider,
			Read: func(port int) (int, error) {
				return red.ReadProbe(port, func() (int, error) { return adc.Read(port) })
			},
			Store:    smoker,
			Displays: displays,
			Log:      slog.Default(),
			Now:      time.Now,
		})
		gobot.Every(10*time.Millisecond, probes.Sample)
		gobot.Every(5000*time.Millisecond, probes.Window)
	}
	robot := deviceapi.NewRobot(smoker,
		[]gobot.Connection{a},
		[]gobot.Device{adc},
		work,
	)

	manager.AddRobot(robot)
	if err := manager.Start(); err != nil {
		fatal("gobot manager stopped", err)
	}
}

func check(err error) {
	if err != nil {
		fatal("startup failed", err)
	}
}

// fatal logs msg and err as one error line and exits 1, as log.Fatal did.
func fatal(msg string, err error) {
	slog.Error(msg, logging.Err(err))
	os.Exit(1)
}

// oledCandidates is Gobot's SSD1306 driver at each address the SSD1309 may
// answer at, on the Pi's I2C bus 1.
func oledCandidates(a *raspi.Adaptor) []display.OLEDCandidate {
	var out []display.OLEDCandidate
	for _, addr := range display.OLEDAddresses {
		out = append(out, display.OLEDCandidate{
			Addr: addr,
			Device: gobot_i2c.NewSSD1306Driver(a,
				gobot_i2c.WithBus(1),
				gobot_i2c.WithAddress(addr),
				gobot_i2c.WithSSD1306DisplayWidth(display.OLEDWidth),
				gobot_i2c.WithSSD1306DisplayHeight(display.OLEDHeight)),
		})
	}
	return out
}

// lcdDevice is the 20 × 4 LCD behind its PCF8574 backpack, through
// davecheney/i2c. That library drops write errors, so Open and WriteLine
// first write the backlight byte themselves: it fails when nothing answers.
type lcdDevice struct {
	bus *dc_i2c.I2C
	lcd *dc_i2c.Lcd
}

// lcdBacklight is the PCF8574 byte with only the backlight pin (P3) high.
const lcdBacklight = 0x08

func (d *lcdDevice) Open() error {
	if d.bus == nil {
		bus, err := dc_i2c.New(display.LCDAddress, 1)
		if err != nil {
			return err
		}
		d.bus = bus
	}
	if _, err := d.bus.WriteByte(lcdBacklight); err != nil {
		return err
	}
	lcd, err := dc_i2c.NewLcd(d.bus, 2, 1, 0, 4, 5, 6, 7, 3)
	if err != nil {
		return err
	}
	lcd.BacklightOn()
	lcd.Clear()
	lcd.Home()
	d.lcd = lcd
	return nil
}

func (d *lcdDevice) WriteLine(row int, text string) error {
	if _, err := d.bus.WriteByte(lcdBacklight); err != nil {
		return err
	}
	if err := SetPosition(*d.lcd, row, 0); err != nil {
		return err
	}
	_, err := fmt.Fprint(d.lcd, text)
	return err
}

// I had to rewrite the SetPosition becuase the original from the Dave Cheney
// wasn't working with my hardware. I will investigate at some point. For now,
// this works...
func SetPosition(lcd dc_i2c.Lcd, top, left int) (err error) {
	const CMD_DDRAM_Set = 0x80
	ErrInvalidPosition := errors.New("invalid position value")
	rowOffsets := []int{0, 64, 20, 84}
	rows := 4

	if top < 1 || top > 4 {
		err = ErrInvalidPosition
		return
	}
	if left < 0 || left > 39 {
		err = ErrInvalidPosition
		return
	}
	var newAddress = left + rowOffsets[top-1]
	if left < 0 || (rows == 1 && newAddress >= 80) || (rows > 1 && newAddress >= 104) {
		err = ErrInvalidPosition
		return
	}

	lcd.Command(byte(CMD_DDRAM_Set | newAddress))
	return nil
}
