package iothub

import (
	"context"
	"errors"
	"slices"
	"testing"

	mqtt "github.com/eclipse/paho.mqtt.golang"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/await"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock/clocktest"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/iothub/iothubtest"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry/telemetrytest"
)

func awaitCount(t *testing.T, r *telemetrytest.Reader, op telemetry.Operation, outcome string, want int64) {
	t.Helper()
	await.Until(t, string(op)+" "+outcome+" count", func() bool { return r.Count(op, outcome) == want },
		func() any { return r.Operations() }, r)
}

// Every twin apply is a twin_apply operation: the GET on connect and each
// patch count as successes, and an apply whose report IoT Hub refuses counts
// as an error, all tagged with the Device id.
func TestTwinApply_RecordsREDMetrics(t *testing.T) {
	b := iothubtest.NewBroker(t)
	r := telemetrytest.New(t)
	m := r.Metrics(testDeviceID, clocktest.New(testClockStart))
	startTwinClient(t, b, &memState{}, WithMetrics(m))
	awaitCount(t, r, telemetry.OpTwinApply, telemetry.OutcomeSuccess, 1)

	v := b.SetDesired(map[string]any{"activeCookId": "c1"})
	awaitReport(t, b, "the patch's report", "c1", nil, v)
	awaitCount(t, r, telemetry.OpTwinApply, telemetry.OutcomeSuccess, 2)

	b.FailNextReport(429)
	b.SetDesired(map[string]any{"activeCookId": "c2"})
	awaitCount(t, r, telemetry.OpTwinApply, telemetry.OutcomeError, 1)

	for _, p := range r.Operations() {
		if p.DeviceID != testDeviceID {
			t.Errorf("data point %+v is not tagged with device %q", p, testDeviceID)
		}
	}
	if n := r.Count(telemetry.OpTwinApply, telemetry.OutcomeSuccess); n != 2 {
		t.Errorf("successes = %d, want 2", n)
	}
}

// Connected follows the connection: up after connect, down once it drops,
// up again after the redial, down after Close.
func TestConnected_FollowsTheConnection(t *testing.T) {
	b := iothubtest.NewBroker(t)
	c, clk := startTwinClient(t, b, &memState{})
	if !c.Connected() {
		t.Fatal("Connected = false after the first sync")
	}

	b.DropConnections()
	// The client backs off once it has seen the drop.
	await.Until(t, "the reconnect backoff", func() bool { return slices.Contains(clk.Pending(), testBackoff) },
		func() any { return clk.Pending() }, clk)
	if c.Connected() {
		t.Error("Connected = true after the connection dropped")
	}

	clk.Advance(testBackoff)
	await.Until(t, "the twin GET on the redial", func() bool { return slices.Contains(b.TwinGets(), 2) },
		func() any { return b.TwinGets() }, b)
	if !c.Connected() {
		t.Error("Connected = false after the redial")
	}

	if err := c.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if c.Connected() {
		t.Error("Connected = true after Close")
	}
}

// lostOnConnect is a paho client whose connection is lost after CONNECT
// succeeds but before Connect returns to the AzureClient: paho calls the
// lost handler first.
type lostOnConnect struct {
	mqtt.Client
	opts *mqtt.ClientOptions
}

func (c lostOnConnect) Connect() mqtt.Token {
	tok := c.Client.Connect()
	tok.Wait()
	if tok.Error() == nil {
		c.opts.OnConnectionLost(c.Client, errors.New("lost during connect"))
	}
	return tok
}

// A connection lost before Connect returned is not up: Connected stays false.
func TestConnected_FalseWhenLostWhileConnecting(t *testing.T) {
	b := iothubtest.NewBroker(t)
	c, err := NewX509Client(testHub, testDeviceID, deviceCert(t, testDeviceID),
		WithBrokerURL(b.URL()), WithClock(clocktest.New(testClockStart)),
		withMQTTClient(func(o *mqtt.ClientOptions) mqtt.Client {
			return lostOnConnect{Client: mqtt.NewClient(o), opts: o}
		}))
	if err != nil {
		t.Fatalf("NewX509Client: %v", err)
	}
	t.Cleanup(func() { _ = c.Close() })

	c.mu.Lock()
	err = c.ensureConnectedLocked(context.Background())
	c.mu.Unlock()
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	if c.Connected() {
		t.Error("Connected = true for a connection lost while it connected")
	}
}

func TestConnected_FalseBeforeStart(t *testing.T) {
	c, err := NewX509Client(testHub, testDeviceID, deviceCert(t, testDeviceID))
	if err != nil {
		t.Fatalf("NewX509Client: %v", err)
	}
	if c.Connected() {
		t.Error("Connected = true before Start")
	}
}
