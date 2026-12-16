//go:build testserver

// The mock controller: make dev (and nx serve device-controller) runs this
// in place of main.go, which needs the ADC and the LCD. It serves the real
// controller's HTTP layer (internal/deviceapi) on the real port, so its
// get_status and get_temps bodies are the real controller's, envelope
// included (#850). Only the temperatures are made up.
package main

import (
	"log/slog"
	"math"
	"net/http"
	"os"
	"time"

	"gobot.io/x/gobot/v2"

	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/deviceapi"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/logging"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/tempunit"
)

// mockSource is a StatusSource with made-up temperatures that move with now:
// smoker 215–235 °F, Food 1 160–170 °F, Food 2 141–149 °F, Food Ports 3 and
// 4 empty.
type mockSource struct {
	now func() time.Time
}

func (m mockSource) Status() deviceapi.Status {
	now := m.now().UTC()
	sec := now.Unix()
	return deviceapi.Status{
		TTL:      259200,
		SmokerID: "meatgeek3",
		Temps: deviceapi.Temps{
			SmokerTemp: 225.0 + (float64(sec%20) - 10),
			Food1Temp:  165.0 + (float64(sec%10) - 5),
			Food2Temp:  145.0 + (float64(sec%8) - 4),
			Food3Temp:  math.NaN(), // Food Port 3 empty: served as null
			Food4Temp:  math.NaN(), // Food Port 4 empty
		},
		CurrentTime: now.Truncate(time.Second),
	}
}

// mockSetUnit takes the Device's unit as the real controller's
// set_temperature_unit does (#1009). The mock has no displays, so it only
// logs it.
func mockSetUnit(u tempunit.Unit) error {
	slog.Info("set_temperature_unit: the mock has no displays", "temperatureUnit", u.String())
	return nil
}

// newMockHandler is the real controller's API over a robot reading the mock
// source, with no hardware.
func newMockHandler(now func() time.Time) http.Handler {
	manager := gobot.NewManager()
	manager.AddRobot(deviceapi.NewRobot(mockSource{now: now}, mockSetUnit, nil, nil, nil))
	return deviceapi.NewHandler(manager, deviceapi.Config{Debug: true})
}

func main() {
	logging.Setup(os.Stdout)
	slog.Info("Starting the mock controller API (no hardware)",
		"url", "http://localhost:"+deviceapi.Port,
		"get_status", "/api/robots/"+deviceapi.RobotName+"/commands/get_status",
		"get_temps", "/api/robots/"+deviceapi.RobotName+"/commands/get_temps")

	server := &http.Server{
		Addr:              ":" + deviceapi.Port,
		Handler:           newMockHandler(time.Now),
		ReadHeaderTimeout: 30 * time.Second,
	}
	if err := server.ListenAndServe(); err != nil {
		slog.Error("mock controller API stopped", logging.Err(err))
		os.Exit(1)
	}
}
