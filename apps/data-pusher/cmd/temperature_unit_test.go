package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/await"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock/clocktest"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/cooksession"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/dpsmode"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/iothub"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/iothub/iothubtest"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/provision"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/unitsync"
)

// unitController is the controller's set_temperature_unit, answering as the
// controller does. It is an await.Source.
type unitController struct {
	await.Signal
	mu    sync.Mutex
	units []string
}

func (c *unitController) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost || r.URL.Path != "/api/robots/MeatGeekBot/commands/set_temperature_unit" {
		http.NotFound(w, r)
		return
	}
	raw, _ := io.ReadAll(r.Body)
	var body struct {
		TemperatureUnit string `json:"temperatureUnit"`
	}
	_ = json.Unmarshal(raw, &body)
	c.mu.Lock()
	c.units = append(c.units, body.TemperatureUnit)
	c.mu.Unlock()
	inner, _ := json.Marshal(map[string]string{"temperatureUnit": body.TemperatureUnit})
	_ = json.NewEncoder(w).Encode(map[string]string{"result": string(inner)})
	c.Notify()
}

func (c *unitController) got() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.units...)
}

// #1009, through the pusher's own wiring: the Device's unit the API wrote to
// the twin's desired temperatureUnit reaches the controller's
// set_temperature_unit on connect, and a later change of the unit reaches it
// as a desired patch.
func TestTemperatureUnit_TwinUnitReachesTheController(t *testing.T) {
	broker := iothubtest.NewBroker(t)
	broker.SetDesiredQuietly(map[string]any{"temperatureUnit": "celsius"})
	ctrl := &unitController{}
	srv := httptest.NewServer(ctrl)
	t.Cleanup(srv.Close)

	clk := clocktest.New(time.Unix(1_700_000_000, 0))
	state := t.TempDir()
	if err := provision.SaveAssignment(state, provision.Assignment{AssignedHub: "test-hub.azure-devices.net", DeviceID: "pi-1", RegisteredAt: clk.Now()}); err != nil {
		t.Fatal(err)
	}
	cfg := loadConfig([]string{"--device-url", srv.URL}, envOf(map[string]string{
		dpsmode.EnvIDScope:  "0ne00ABCDEF",
		dpsmode.EnvDeviceID: "pi-1",
		dpsmode.EnvStateDir: state,
	}))
	ctx, cancel := context.WithCancel(context.Background())
	units := unitsync.New(cfg.DeviceURL, clk)
	done := make(chan struct{})
	go func() { units.Run(ctx); close(done) }()
	defer func() { cancel(); <-done }()

	client, err := newIoTHubClient(cfg, cooksession.NewMemory(), units, clk, testMetrics(t), nil, iothub.WithBrokerURL(broker.URL()))
	if err != nil {
		t.Fatalf("newIoTHubClient: %v", err)
	}
	defer client.Close()
	client.Start(ctx)

	await.Until(t, "the controller told celsius", func() bool { return slices.Equal(ctrl.got(), []string{"celsius"}) },
		func() any { return ctrl.got() }, ctrl)

	broker.SetDesired(map[string]any{"temperatureUnit": "fahrenheit"})
	await.Until(t, "the controller told fahrenheit", func() bool { return slices.Equal(ctrl.got(), []string{"celsius", "fahrenheit"}) },
		func() any { return ctrl.got() }, ctrl)
}
