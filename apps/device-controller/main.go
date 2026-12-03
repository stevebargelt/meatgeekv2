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
	"strconv"
	"time"

	dc_i2c "github.com/davecheney/i2c"
	queue "github.com/stevebargelt/meatgeekv2/apps/device-controller/goqueue"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/deviceapi"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/logging"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/redmetrics"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/rtd"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/telemetry"

	"go.opentelemetry.io/otel"

	// Updated to gobot.io/x/gobot/v2 for Go 1.25 compatibility
	"gobot.io/x/gobot/v2"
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

	i, err := dc_i2c.New(0x27, 1)
	check(err)
	lcd, err := dc_i2c.NewLcd(i, 2, 1, 0, 4, 5, 6, 7, 3)
	check(err)
	lcd.BacklightOn()
	lcd.Clear()
	lcd.Home()
	SetPosition(*lcd, 1, 0)
	fmt.Fprint(lcd, "MeatGeek Temp")
	SetPosition(*lcd, 2, 0)
	fmt.Fprint(lcd, "Line 2")
	SetPosition(*lcd, 3, 0)
	fmt.Fprint(lcd, "Line 3")
	SetPosition(*lcd, 4, 0)
	fmt.Fprint(lcd, "Line 4")

	RTDs := []*RTD{}
	for i := 0; i < rtd.Ports; i++ {
		probe := new(RTD)
		probe.title = "Food" + strconv.Itoa(i)
		probe.channel = i
		probe.resistanceQueue = *queue.New(100)
		probe.temp = math.NaN()
		probe.tempCorrection = divider.Correction(i)
		RTDs = append(RTDs, probe)
	}
	RTDs[0].title = "Smoker"

	work := func() {
		gobot.Every(10*time.Millisecond, func() {
			for _, probe := range RTDs {
				result, err := red.ReadProbe(probe.channel, func() (int, error) {
					return adc.Read(probe.channel)
				})

				if err != nil {
					slog.Error("ADC read failed", "port", probe.channel, logging.Err(err))
				}
				// A rail count (0 or 1023) converts to 0, which makes the
				// whole window "no reading" (see rtd.Divider.Resistance).
				probe.resistanceQueue.Push(divider.Resistance(result))
			}

		})
		gobot.Every(5000*time.Millisecond, func() {
			window := make([]any, 0, len(RTDs))
			for _, probe := range RTDs {
				// A window gives a temperature only if every sample is a
				// plausible probe resistance; otherwise the probe has no
				// reading (NaN: null in get_status, "unplg" on the LCD). The
				// previous value is never kept (HAR-151).
				probe.temp = rtd.Reading(rtd.Samples(probe.resistanceQueue.Values()), probe.tempCorrection)
				window = append(window, slog.Group(probe.title,
					logging.Number("resAverageQueue", probe.resistanceQueue.Average()),
					logging.Number("temp", probe.temp)))
			}
			// One line per window for all five Ports: {"Smoker":{"resAverageQueue":…,"temp":…},"Food1":…}.
			slog.Info("probe window", window...)
			smoker.Update(func(s *deviceapi.Status) {
				s.Temps.SmokerTemp = RTDs[0].temp
				s.Temps.Food1Temp = RTDs[1].temp
				s.Temps.Food2Temp = RTDs[2].temp
				s.Temps.Food3Temp = RTDs[3].temp
				s.Temps.Food4Temp = RTDs[4].temp
				s.CurrentTime = time.Now()
			})

			left := formatCell(RTDs[1].title, RTDs[1].temp)
			right := formatCell(RTDs[2].title, RTDs[2].temp)
			line := justifyWithSpaces(left, right, 20)
			SetPosition(*lcd, 1, 0)
			fmt.Fprint(lcd, line)
			left = formatCell(RTDs[3].title, RTDs[3].temp)
			right = formatCell(RTDs[4].title, RTDs[4].temp)
			line = justifyWithSpaces(left, right, 20)
			SetPosition(*lcd, 2, 0)
			fmt.Fprint(lcd, justifyWithSpaces(left, right, 20))
			SetPosition(*lcd, 3, 0)
			fmt.Fprint(lcd, formatTemp(RTDs[0].title, RTDs[0].temp))
			SetPosition(*lcd, 4, 0)
			t := time.Now()
			fmt.Fprint(lcd, t.Format("Mon Jan 2 15:04"))
		})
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

// /RTD is a Resisteance Temperature Detector
type RTD struct {
	title           string
	channel         int
	resistanceQueue queue.Queue
	tempCorrection  float64
	temp            float64 // Fahrenheit, corrected; NaN when the probe has no reading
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

func justifyWithSpaces(string1, string2 string, maxChars int) string {
	if len(string1)+len(string2) > maxChars {
		if len(string1) > 10 {
			string1 = string1[0:9]
		}
		if len(string2) > 10 {
			string2 = string2[0:9]
		}
	}
	spacesCount := maxChars - len(string2)
	return (fmt.Sprintf("%-*v%v", spacesCount, string1, string2))
}

// formatTemp shows "unplg" for a probe with no reading (NaN), and the
// temperature otherwise, including one at or below 0 °F.
func formatTemp(title string, temp float64) string {
	return rtd.Format(title, temp)
}

// formatCell is one Food Port cell of a shared LCD row ("Food1 225", "Food3 ---").
func formatCell(title string, temp float64) string {
	return rtd.FormatCell(title, temp)
}
