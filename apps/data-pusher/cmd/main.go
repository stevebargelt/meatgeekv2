// Command meatgeek-pusher is the data-pusher service. It polls the
// local device-controller and hands each Reading to the Reading outbox
// (internal/outbox), which maps it V1 -> V2, persists it to a disk-backed FIFO
// queue and drains the queue to Azure IoT Hub. The active
// cook comes from the IoT Hub device twin: its desired properties carry the
// cook id and correlation id, which ride on every outbound reading (the
// `cookId` body field and the `correlation.id` message property).
//
// Architectural model (ticket #5): single-writer-through-queue.
//
//	[collector] --samples--> [outbox.Add] --> [disk queue] --> [outbox.Run] --> iothub.AzureClient
//	                              ^                                                  |
//	                              | Snapshot             one MQTT connection: telemetry + twin
//	                              |                                                  |
//	                       cooksession.Store <------ApplyDesired------ [twin: GET on connect, desired patches]
//
// The collector is a pure producer; the outbox's Run is the sole writer of
// telemetry. Cook-session state lives only in cooksession.Store (persisted,
// so a boot with no network still stamps the last cook); the twin is its only
// writer, and the outbox reads both ids in one snapshot per Reading. The IoT Hub client
// connects at startup and stays connected, so desired patches arrive while the
// device is idle; every (re)connect re-reads the twin, which is how a device
// that was offline when a cook started picks it up (HAR-58).
//
// The device authenticates to IoT Hub only in DPS mode (MEATGEEK_DPS_ID_SCOPE
// set; --mock-iot aside): it creates its own X.509 identity, registers with
// the Device Provisioning Service and connects with its certificate. The
// subcommand `meatgeek-pusher identity init` creates the identity and prints
// only its certificate. The device also mints a claim code, keeps it under the
// state dir and reports only its hash in the twin (goal HAR-130);
// `meatgeek-pusher claim-code` prints the current code.
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/clock"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/collector"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/cooksession"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/dpsmode"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/iothub"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/outbox"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/provision"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/telemetry"
	"github.com/stevebargelt/meatgeekv2/apps/data-pusher/internal/unitsync"

	"github.com/sirupsen/logrus"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/trace"
)

var (
	Version   = "dev"
	BuildTime = "unknown"
)

// defaultQueueDir is the production root for the disk-backed queue.
// Mirrors cooksession.DefaultStatePath's neighborhood so an operator can
// `chown meatgeek-pusher /var/lib/meatgeek-pusher` once and have both
// pieces of state co-located.
const defaultQueueDir = "/var/lib/meatgeek-pusher/queue"

type Config struct {
	DeviceURL string
	// DPS is DPS mode's configuration, required unless MockIoT.
	DPS                  dpsmode.Config
	PollInterval         time.Duration
	Debug                bool
	MockIoT              bool
	MockDeviceID         string
	QueueDir             string
	CookSessionStatePath string
}

func main() {
	// The subcommands own stdout: they run before anything else can write
	// there.
	if code, ok := subcommand(os.Args[1:], os.Getenv, os.Stdout, os.Stderr, clock.Real()); ok {
		os.Exit(code)
	}

	config := loadConfig(os.Args[1:], os.Getenv)
	setupLogging(config.Debug)

	logrus.WithFields(logrus.Fields{
		"version":   Version,
		"buildTime": BuildTime,
	}).Info("Starting MeatGeek Data Pusher")

	ctx := context.Background()
	shutdown, err := telemetry.SetupTracing(ctx)
	if err != nil {
		logrus.WithError(err).Fatal("Failed to set up tracing")
	}
	defer shutdown()

	meters, shutdownMetrics, err := telemetry.SetupMetrics(ctx)
	if err != nil {
		logrus.WithError(err).Fatal("Failed to set up metrics")
	}
	defer shutdownMetrics()

	tracer := otel.Tracer("meatgeek-pusher")

	if err := run(ctx, config, tracer, meters); err != nil {
		logrus.WithError(err).Fatal("Service failed")
	}

	logrus.Info("MeatGeek Data Pusher stopped")
}

// subcommand runs `identity init` (prints only the certificate) or
// `claim-code` (only reads the claim file and prints one JSON line) when args
// name one, and returns its exit code; ok is false for the service itself.
func subcommand(args []string, getenv func(string) string, stdout, stderr io.Writer, clk clock.Clock) (code int, ok bool) {
	if len(args) == 0 {
		return 0, false
	}
	switch args[0] {
	case "identity":
		return dpsmode.IdentityCommand("meatgeek-pusher", args[1:], getenv, stdout, stderr, clk), true
	case "claim-code":
		return dpsmode.ClaimCodeCommand("meatgeek-pusher", args[1:], getenv, stdout, stderr, clk), true
	}
	return 0, false
}

// loadConfig reads the configuration from flags, each defaulting to its
// environment variable; DPS mode is configured by environment only. It exits
// on a flag error, as flag.Parse does.
func loadConfig(args []string, getenv func(string) string) Config {
	config := Config{}
	env := envReader(getenv)
	fs := flag.NewFlagSet("meatgeek-pusher", flag.ExitOnError)

	fs.StringVar(&config.DeviceURL, "device-url",
		env.String("DEVICE_URL", "http://localhost:3000"),
		"Device controller URL")

	fs.DurationVar(&config.PollInterval, "poll-interval",
		env.Duration("POLL_INTERVAL", 5*time.Second),
		"Polling interval for device data")

	fs.BoolVar(&config.Debug, "debug",
		env.Bool("DEBUG", false),
		"Enable debug logging")

	fs.BoolVar(&config.MockIoT, "mock-iot",
		env.Bool("MOCK_IOT", false),
		"Use mock IoT Hub client (for development)")

	fs.StringVar(&config.MockDeviceID, "mock-device-id",
		env.String("MOCK_DEVICE_ID", "meatgeek-mock"),
		"Device id used when --mock-iot is set (otherwise it is "+dpsmode.EnvDeviceID+")")

	fs.StringVar(&config.QueueDir, "queue-dir",
		env.String("QUEUE_DIR", defaultQueueDir),
		"Directory for the disk-backed outbound queue")

	fs.StringVar(&config.CookSessionStatePath, "cooksession-state-path",
		env.String("COOKSESSION_STATE_PATH", cooksession.DefaultStatePath),
		"Path to the persisted cook-session state file")

	config.DPS = dpsmode.Config{
		IDScope:  env.String(dpsmode.EnvIDScope, ""),
		DeviceID: env.String(dpsmode.EnvDeviceID, ""),
		Endpoint: env.String(dpsmode.EnvEndpoint, provision.DefaultEndpoint),
		StateDir: env.String(dpsmode.EnvStateDir, dpsmode.DefaultStateDir),
	}

	_ = fs.Parse(args)

	return config
}

// iotMode is how the pusher reaches IoT Hub.
type iotMode int

const (
	modeMock iotMode = iota
	modeDPS
)

// runbook is where an operator learns to set the device up for DPS mode.
const runbook = "docs/devices/runbook.md"

// errNoIDScope is the refusal when neither --mock-iot nor DPS mode is
// configured.
var errNoIDScope = fmt.Errorf("%s is not set: the pusher connects to IoT Hub only in DPS mode, as the device's own X.509 identity (set %s and %s; see %s), or with --mock-iot", dpsmode.EnvIDScope, dpsmode.EnvIDScope, dpsmode.EnvDeviceID, runbook)

// iotMode decides the mode, or refuses the configuration.
func (c Config) iotMode() (iotMode, error) {
	switch {
	case c.MockIoT:
		return modeMock, nil
	case !c.DPS.Enabled():
		return 0, errNoIDScope
	}
	if err := c.DPS.Validate(); err != nil {
		return 0, fmt.Errorf("DPS mode: %w (see %s)", err, runbook)
	}
	return modeDPS, nil
}

func setupLogging(debug bool) {
	logrus.SetFormatter(&logrus.JSONFormatter{
		TimestampFormat: time.RFC3339,
	})
	// A line logged WithContext inside a span carries trace_id and span_id.
	logrus.AddHook(telemetry.TraceHook{})

	if debug {
		logrus.SetLevel(logrus.DebugLevel)
	} else {
		logrus.SetLevel(logrus.InfoLevel)
	}
}

// run is the service. meters receives its RED metrics (#433 decision 7): each
// poll, publish and twin apply, the queue and the IoT Hub connection, tagged
// with the Device id.
func run(ctx context.Context, config Config, tracer trace.Tracer, meters metric.MeterProvider) error {
	// No long-lived process-scoped span is opened here. Rooting every worker's
	// work in a single "main.run" span is exactly what produced one giant
	// trace per process lifetime (F3). Instead, each reading opens its own
	// span at enqueue time (in its poll's trace), the outbox's Run continues
	// that trace from the persisted traceparent, and the collector's poll spans
	// — started from this span-less ctx — become their own roots per poll.

	logrus.WithFields(logrus.Fields{
		"deviceURL":    config.DeviceURL,
		"pollInterval": config.PollInterval,
		"mockIoT":      config.MockIoT,
		"queueDir":     config.QueueDir,
	}).Info("Starting data collection service")

	// Cook session store: the twin writes it, the outbox reads it. Falls
	// back to a user-home path if the configured path is not writable, so
	// this works under `go run`.
	sess, err := cooksession.Open(config.CookSessionStatePath)
	if err != nil {
		return fmt.Errorf("open cook session store: %w", err)
	}
	loaded := sess.Snapshot()
	logrus.WithFields(logrus.Fields{
		"cookId":                derefOrEmpty(loaded.CookID),
		"correlationId":         derefOrEmpty(loaded.CorrelationID),
		"appliedDesiredVersion": loaded.AppliedDesiredVersion,
		"statePath":             sess.Path(),
	}).Info("Cook session loaded")

	// Graceful shutdown plumbing.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	// Every worker goroutine; the end of run waits for them.
	var wg sync.WaitGroup

	// IoT Hub client. The deviceId is DPS mode's device id in production;
	// for --mock-iot it is the configured mock id.
	var (
		iotClient hubClient
		deviceID  string
	)

	mode, err := config.iotMode()
	if err != nil {
		return err
	}
	// The Device id: the configured mock id under --mock-iot, else DPS
	// mode's, which is also the one the IoT Hub client connects as.
	deviceID = config.MockDeviceID
	if mode == modeDPS {
		deviceID = config.DPS.DeviceID
	}
	if deviceID == "" {
		return fmt.Errorf("deviceId resolved to empty string (mock or DPS mode misconfigured)")
	}
	metrics, err := telemetry.NewMetrics(meters, deviceID, clock.Real())
	if err != nil {
		return fmt.Errorf("create metrics: %w", err)
	}
	if mode == modeMock {
		logrus.Info("Using mock IoT Hub client for development (no device twin: the cook session keeps its persisted state)")
		iotClient = iothub.NewMockClient()
	} else {
		// The twin's desired temperatureUnit goes to the controller, so the
		// Device's displays show it (#1009).
		units := unitsync.New(config.DeviceURL, clock.Real())
		wg.Add(1)
		go func() {
			defer wg.Done()
			units.Run(ctx)
		}()
		azureClient, err := newIoTHubClient(config, sess, units, clock.Real(), metrics, nil)
		if err != nil {
			return fmt.Errorf("failed to create IoT Hub client: %w", err)
		}
		// Connect now and stay connected, so desired patches arrive while
		// the device is idle and the twin GET on connect reconciles the cook.
		azureClient.Start(ctx)
		iotClient = azureClient
	}
	defer func() {
		if err := iotClient.Close(); err != nil {
			logrus.WithError(err).Warn("iothub: close returned error")
		}
	}()

	// The Reading outbox: every Reading is stamped with the Cook, kept on
	// disk and published from there, so an Offline Device loses nothing.
	dir, err := queueDir(config.QueueDir, os.UserHomeDir)
	if err != nil {
		return err
	}
	ob, err := outbox.Open(dir, outbox.Options{
		Clock:    clock.Real(),
		Tracer:   tracer,
		Metrics:  metrics,
		DeviceID: deviceID,
		Cooks:    sess,
	})
	if err != nil {
		return err
	}
	defer func() {
		if err := ob.Close(); err != nil {
			logrus.WithError(err).Warn("queue: close returned error")
		}
	}()

	unobserve, err := metrics.ObserveGauges(telemetry.GaugeSources{
		Queue:     ob.State,
		Connected: iotClient.Connected,
	})
	if err != nil {
		return fmt.Errorf("observe gauges: %w", err)
	}
	// Runs before the outbox's deferred Close: a closed queue reads as empty.
	defer func() {
		if err := unobserve(); err != nil {
			logrus.WithError(err).Warn("metrics: unregistering the gauges failed")
		}
	}()

	tempCollector, err := collector.New(config.DeviceURL, config.PollInterval, tracer, metrics)
	if err != nil {
		return fmt.Errorf("failed to create temperature collector: %w", err)
	}

	sigChan := make(chan os.Signal, 1)
	signal.Notify(sigChan, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		sig := <-sigChan
		logrus.WithField("signal", sig.String()).Info("Received shutdown signal")
		cancel()
	}()

	// Goroutine 1: collector producer. Closes its samples channel on
	// shutdown, which ends addReadings cleanly.
	wg.Add(1)
	go func() {
		defer wg.Done()
		if err := tempCollector.Start(ctx); err != nil && ctx.Err() == nil {
			logrus.WithError(err).Error("collector exited unexpectedly")
		}
	}()

	// Goroutine 2: each collected sample goes into the outbox as a Reading,
	// stamped with the Cook current at that moment.
	wg.Add(1)
	go func() {
		defer wg.Done()
		addReadings(ctx, tempCollector.Samples(), ob)
	}()

	// Goroutine 3: the outbox publishes head-first, acknowledging a Reading
	// only once IoT Hub takes it and retrying a refused one after a delay.
	wg.Add(1)
	go func() {
		defer wg.Done()
		ob.Run(ctx, iotClient)
	}()

	// Wait for ctx cancellation. The collector closes its samples channel on
	// ctx.Done(), which ends addReadings; Run returns on ctx.Done(), after
	// letting a publish already under way finish (up to its timeout, #851).
	// The deferred iotClient.Close runs only after wg.Wait, so that publish
	// still has its connection.
	<-ctx.Done()
	logrus.Info("Shutting down gracefully...")

	// Wait for all goroutines to finish. The deferred ob.Close() then
	// flushes pending fsyncs durably.
	wg.Wait()

	logrus.Info("All workers stopped")
	return nil
}

// newIoTHubClient builds the DPS-mode IoT Hub client, with the device twin
// writing sess and handing its desired temperatureUnit to units. clk times every wait and provOpts go to the DPS client; opts go
// to the IoT Hub client (tests point both at fakes). metrics counts and times
// each twin apply.
func newIoTHubClient(config Config, sess iothub.CookState, units iothub.UnitSink, clk clock.Clock, metrics *telemetry.Metrics, provOpts []provision.Option, opts ...iothub.Option) (*iothub.AzureClient, error) {
	opts = append(opts, iothub.WithCookTwin(sess), iothub.WithUnitTwin(units), iothub.WithMetrics(metrics))
	logrus.WithFields(logrus.Fields{
		"deviceId":    config.DPS.DeviceID,
		"dpsEndpoint": config.DPS.Endpoint,
		"stateDir":    config.DPS.StateDir,
	}).Info("DPS mode: the device's own X.509 certificate, hub assigned by the Device Provisioning Service")
	return dpsmode.NewClient(config.DPS, clk, provOpts, opts...)
}

// addReadings hands each collected sample to the Reading outbox until samples
// closes. Add logs its own failures inside the Reading's span, so its error is
// not logged again here.
func addReadings(ctx context.Context, samples <-chan collector.Sample, ob *outbox.Outbox) {
	for sample := range samples {
		_ = ob.Add(ctx, outbox.Reading{
			Status:      sample.Status,
			TakenAt:     sample.Timestamp,
			Traceparent: sample.Traceparent,
		})
	}
	logrus.Info("enqueuer: samples channel closed, exiting")
}

// queueDir is where the Reading outbox keeps its disk queue: requested when it
// can be created, else ~/.meatgeek-pusher/queue (typical under `go run` as a
// non-root user), with a warning naming both. home is os.UserHomeDir in
// production.
func queueDir(requested string, home func() (string, error)) (string, error) {
	err := os.MkdirAll(requested, 0o755)
	if err == nil {
		return requested, nil
	}
	h, herr := home()
	if herr != nil {
		return "", fmt.Errorf("mkdir queue dir %s: %w", requested, err)
	}
	fallback := filepath.Join(h, ".meatgeek-pusher", "queue")
	if mkErr := os.MkdirAll(fallback, 0o755); mkErr != nil {
		return "", fmt.Errorf("mkdir fallback queue dir %s: %w", fallback, mkErr)
	}
	logrus.WithFields(logrus.Fields{
		"requested": requested,
		"fallback":  fallback,
	}).Warn("queue dir not writable, falling back to user-home location")
	return fallback, nil
}

// hubClient is the IoT Hub client run holds: the AzureClient, or
// iothub.MockClient under --mock-iot. The outbox publishes through it and the
// connected gauge reads it.
type hubClient interface {
	outbox.Publisher
	Connected() bool
	Close() error
}

// derefOrEmpty returns the dereferenced string or "" so log fields stay
// printable when the cook id is nil.
func derefOrEmpty(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// envReader reads configuration from an environment lookup.
type envReader func(string) string

func (e envReader) String(key, defaultValue string) string {
	if value := e(key); value != "" {
		return value
	}
	return defaultValue
}

func (e envReader) Bool(key string, defaultValue bool) bool {
	if value := e(key); value != "" {
		return value == "true" || value == "1"
	}
	return defaultValue
}

func (e envReader) Duration(key string, defaultValue time.Duration) time.Duration {
	if value := e(key); value != "" {
		if duration, err := time.ParseDuration(value); err == nil {
			return duration
		}
	}
	return defaultValue
}
