package deploy

// HAR-144: remote-install.sh, run against a temporary directory as the Pi's
// root (MEATGEEK_ROOT), with fake systemctl, useradd, getent, udevadm,
// runuser, modprobe, chown, journalctl and sleep on PATH, and a fake
// meatgeek-pusher as the installed binary. The fake sleep is the wait's only
// clock: it counts polls and never sleeps.

import (
	"bytes"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

const remoteScript = "remote-install.sh"

// fakeSystemctl keeps each unit's enabled and active state as marker files in
// $FAKE_STATE.
const fakeSystemctl = `#!/usr/bin/env bash
set -u
` + logLine + `
quiet=0
verb=$1
shift
if [[ "${1:-}" == --quiet ]]; then quiet=1; shift; fi
unit=${1:-}
answer() { [[ $quiet -eq 1 ]] || echo "$1"; exit "$2"; }
case "$verb" in
  is-active)
    if [[ -f "$FAKE_STATE/$unit.active" ]]; then answer active 0; else answer inactive 3; fi ;;
  is-enabled)
    if [[ -f "$FAKE_STATE/$unit.enabled" ]]; then answer enabled 0; else answer disabled 1; fi ;;
  enable) touch "$FAKE_STATE/$unit.enabled" ;;
  start | restart)
    # A unit with a .fail marker does not come up.
    if [[ -f "$FAKE_STATE/$unit.fail" ]]; then echo "Job for $unit failed." >&2; exit 1; fi
    touch "$FAKE_STATE/$unit.active" ;;
esac
exit 0
`

const fakeUseradd = `#!/usr/bin/env bash
set -u
` + logLine + `
touch "$FAKE_STATE/user-created"
`

const fakeGetent = `#!/usr/bin/env bash
set -u
` + logLine + `
[[ -f "$FAKE_STATE/user-created" ]] || exit 2
echo "meatgeek:x:999:999::/nonexistent:/usr/sbin/nologin"
`

// fakeRunuser checks the shape "runuser -u meatgeek -- <command>" and runs
// the command as the current user.
const fakeRunuser = `#!/usr/bin/env bash
set -u
` + logLine + `
[[ "$1" == -u && "$2" == meatgeek && "$3" == -- ]] || { echo "fake runuser: unexpected $*" >&2; exit 64; }
shift 3
exec "$@"
`

// fakeRecorder only records: udevadm, modprobe, chown.
const fakeRecorder = `#!/usr/bin/env bash
set -u
` + logLine + `
exit 0
`

const fakeJournalctl = `#!/usr/bin/env bash
set -u
` + logLine + `
echo "meatgeek-pusher: DPS registration refused (401)"
`

// fakeSleep counts polls in $FAKE_STATE/sleeps, and creates the pusher's
// cached DPS assignment ($FAKE_ASSIGNMENT) once FAKE_ASSIGN_AFTER polls have
// passed. It never sleeps.
const fakeSleep = `#!/usr/bin/env bash
set -u
` + logLine + `
n=$(cat "$FAKE_STATE/sleeps" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" >"$FAKE_STATE/sleeps"
if [[ -n "${FAKE_ASSIGN_AFTER:-}" && $n -ge $FAKE_ASSIGN_AFTER ]]; then
  mkdir -p "$(dirname "$FAKE_ASSIGNMENT")"
  echo '{"assignedHub":"hub","deviceId":"x"}' >"$FAKE_ASSIGNMENT"
fi
`

// fakePusher stands in for the installed meatgeek-pusher. identity init
// creates a key and a certificate once and prints the certificate (or, with
// FAKE_PRINT_KEY=1, the key too). claim-code has no code until
// FAKE_CLAIM_AFTER polls, an expired one until FAKE_EXPIRED_UNTIL polls, and
// then prints $FAKE_DIR/claim.out.
const fakePusher = `#!/usr/bin/env bash
set -u
` + logLine + `
sd=""
id=""
prev=""
for a in "$@"; do
  [[ "$prev" == --state-dir ]] && sd=$a
  [[ "$prev" == --device-id ]] && id=$a
  prev=$a
done
case "$1" in
  identity)
    mkdir -p "$sd/identity"
    if [[ ! -f "$sd/identity/device.key" ]]; then
      # Split, so this script's own text does not hold the key material.
      printf -- '-----BEGIN PRIVATE KEY-----\n%s\n-----END PRIVATE KEY-----\n' "FAKEKEY""MATERIAL" >"$sd/identity/device.key"
      printf -- '-----BEGIN CERTIFICATE-----\nFAKECERT-%s\n-----END CERTIFICATE-----\n' "$id" >"$sd/identity/device.crt"
    fi
    [[ "${FAKE_PRINT_KEY:-}" == 1 ]] && cat "$sd/identity/device.key"
    cat "$sd/identity/device.crt"
    ;;
  claim-code)
    n=$(cat "$FAKE_STATE/sleeps" 2>/dev/null || echo 0)
    if [[ $n -lt ${FAKE_CLAIM_AFTER:-0} ]]; then
      echo "meatgeek-pusher claim-code: no claim code yet" >&2
      exit 3
    fi
    if [[ $n -lt ${FAKE_EXPIRED_UNTIL:-0} ]]; then
      echo '{"deviceId":"meatgeek-abcdef12","state":"expired"}'
      exit 0
    fi
    cat "$FAKE_DIR/claim.out"
    ;;
esac
`

const unclaimedLine = `{"deviceId":"meatgeek-abcdef12","state":"unclaimed","claimCode":"7K3M-9QXR-2HTV","expiresAt":"2026-11-24T12:00:00Z"}`

type piEnv struct {
	t                          *testing.T
	dir, root, bin, state, log string
	fixtures, bundle           string
	extraEnv                   []string
}

// newPiEnv lays out a fresh Pi: I2C on (/dev/i2c-1 exists), Debian's
// config.txt, and the bundle onboard-pi.sh copies to /tmp/meatgeek-onboard.
func newPiEnv(t *testing.T) *piEnv {
	t.Helper()
	dir := t.TempDir()
	e := &piEnv{
		t:        t,
		dir:      dir,
		root:     filepath.Join(dir, "root"),
		bin:      filepath.Join(dir, "bin"),
		state:    filepath.Join(dir, "state"),
		fixtures: filepath.Join(dir, "fixtures"),
		log:      filepath.Join(dir, "calls.log"),
	}
	e.bundle = filepath.Join(e.root, remoteDir)
	for _, d := range []string{e.bin, e.state, e.fixtures, e.bundle,
		filepath.Join(e.root, "dev"), filepath.Join(e.root, "boot/firmware")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	e.write("dev/i2c-1", "", 0o644)
	e.write("boot/firmware/config.txt", "[all]\nkernel=vmlinuz\n", 0o755)
	for name, script := range map[string]string{
		"systemctl": fakeSystemctl, "useradd": fakeUseradd, "getent": fakeGetent,
		"runuser": fakeRunuser, "udevadm": fakeRecorder, "modprobe": fakeRecorder,
		"chown": fakeRecorder, "journalctl": fakeJournalctl, "sleep": fakeSleep,
	} {
		if err := os.WriteFile(filepath.Join(e.bin, name), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	linkHostTools(t, e.bin)
	// The bundle: the repository's units, rule and script, a stand-in
	// controller, and the fake pusher.
	for _, f := range []string{"meatgeek-controller.service", "meatgeek-pusher.service", "99-meatgeek.rules", remoteScript,
		watchdogScript, "meatgeek-wifi-watchdog.service", "meatgeek-wifi-watchdog.timer"} {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		e.writeBundle(f, string(b), 0o644)
	}
	e.writeBundle("meatgeek-controller", "controller v1\n", 0o755)
	e.writeBundle("meatgeek-otelcol", "collector v1\n", 0o755)
	e.writeBundle("meatgeek-otelcol.service", string(mustRead(t, "meatgeek-otelcol.service")), 0o644)
	e.writeBundle("meatgeek-otelcol.yaml", string(mustRead(t, collectorConfig)), 0o644)
	e.writeBundle("meatgeek-pusher", fakePusher, 0o755)
	if err := os.WriteFile(filepath.Join(e.fixtures, "claim.out"), []byte(unclaimedLine+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return e
}

func (e *piEnv) write(rel, content string, mode os.FileMode) {
	e.t.Helper()
	p := filepath.Join(e.root, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		e.t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), mode); err != nil {
		e.t.Fatal(err)
	}
}

func (e *piEnv) writeBundle(name, content string, mode os.FileMode) {
	e.t.Helper()
	if err := os.MkdirAll(e.bundle, 0o700); err != nil {
		e.t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(e.bundle, name), []byte(content), mode); err != nil {
		e.t.Fatal(err)
	}
}

func (e *piEnv) read(rel string) string {
	e.t.Helper()
	b, err := os.ReadFile(filepath.Join(e.root, rel))
	if err != nil {
		e.t.Fatal(err)
	}
	return string(b)
}

func (e *piEnv) exists(rel string) bool {
	_, err := os.Stat(filepath.Join(e.root, rel))
	return err == nil
}

func (e *piEnv) run(extraEnv []string, args ...string) onboardResult {
	e.t.Helper()
	cmd := exec.Command(filepath.Join(e.bin, "bash"), append([]string{filepath.Join(e.bundle, remoteScript)}, args...)...)
	cmd.Env = append(append([]string{
		"PATH=" + e.bin,
		"HOME=" + e.dir,
		"TMPDIR=" + e.dir,
		"MEATGEEK_ROOT=" + e.root,
		"FAKE_LOG=" + e.log,
		"FAKE_STATE=" + e.state,
		"FAKE_DIR=" + e.fixtures,
		"FAKE_ASSIGNMENT=" + filepath.Join(e.root, "var/lib/meatgeek-pusher/identity/assignment.json"),
	}, e.extraEnv...), extraEnv...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	r := onboardResult{stdout: stdout.String(), stderr: stderr.String()}
	var exitErr *exec.ExitError
	switch {
	case err == nil:
	case errors.As(err, &exitErr):
		r.code = exitErr.ExitCode()
	default:
		e.t.Fatalf("running %s: %v", remoteScript, err)
	}
	r.calls = readCalls(e.t, e.log)
	if strings.Contains(r.stdout+r.stderr, "FAKEKEYMATERIAL") {
		e.t.Errorf("the device key reached the output:\n%s%s", r.stdout, r.stderr)
	}
	return r
}

func (e *piEnv) install(extraEnv ...string) onboardResult {
	e.t.Helper()
	return e.run(extraEnv, "install", "--device-id", derivedID)
}

func (e *piEnv) start(extraEnv ...string) onboardResult {
	e.t.Helper()
	return e.run(extraEnv, startArgs()...)
}

// The collector's settings onboard-pi.sh passes to the start phase.
const (
	tenantID         = "11111111-2222-3333-4444-555555555555"
	telemetryAppID   = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
	dceHost          = "https://meatgeek-v2-dev-otlp-dce-x1y2.westus2-1.ingest.monitor.azure.com"
	metricsDCEHost   = "https://meatgeek-v2-dev-otlp-metrics-dce-z9.westus2-1.metrics.ingest.monitor.azure.com"
	dcrID            = "dcr-0123456789abcdef0123456789abcdef"
	metricsDCRID     = "dcr-fedcba9876543210fedcba9876543210"
	tracesEndpoint   = dceHost + "/dataCollectionRules/" + dcrID + "/streams/Microsoft-OTLP-Traces/otlp/v1/traces"
	logsEndpoint     = dceHost + "/dataCollectionRules/" + dcrID + "/streams/Microsoft-OTLP-Logs/otlp/v1/logs"
	metricsEndpoint  = metricsDCEHost + "/datacollectionRules/" + metricsDCRID + "/streams/Custom-Metrics-Otel/otlp/v1/metrics"
	collectorConfig  = "../../collector/config.sample.yaml"
	telemetryPEMPath = "/var/lib/meatgeek-otelcol/identity/telemetry.pem"
)

func startArgs() []string {
	return []string{"start", "--device-id", derivedID, "--id-scope", idScope,
		"--tenant-id", tenantID, "--client-id", telemetryAppID, "--traces-endpoint", tracesEndpoint,
		"--logs-endpoint", logsEndpoint, "--metrics-endpoint", metricsEndpoint}
}

// systemWrites are the calls that change the system, as opposed to the
// queries (systemctl is-*, getent) and the pusher's own subcommands.
func systemWrites(cs []call) []call {
	var w []call
	for _, c := range cs {
		switch c.tool {
		case "useradd", "udevadm", "modprobe":
			w = append(w, c)
		case "nmcli":
			if len(c.args) > 1 && c.args[0] == "connection" && c.args[1] == "modify" {
				w = append(w, c)
			}
		case "systemctl":
			if !strings.HasPrefix(c.args[0], "is-") {
				w = append(w, c)
			}
		}
	}
	return w
}

func callStrings(cs []call) []string {
	var s []string
	for _, c := range cs {
		s = append(s, c.String())
	}
	return s
}

type fileStat struct {
	mode  fs.FileMode
	mtime time.Time
	size  int64
}

// snapshot records every file under the root except the bundle, which is the
// scratch space onboard-pi.sh replaces on each run.
func (e *piEnv) snapshot() map[string]fileStat {
	e.t.Helper()
	m := map[string]fileStat{}
	err := filepath.WalkDir(e.root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if path == e.bundle {
			return filepath.SkipDir
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		m[strings.TrimPrefix(path, e.root)] = fileStat{info.Mode(), info.ModTime(), info.Size()}
		return nil
	})
	if err != nil {
		e.t.Fatal(err)
	}
	return m
}

// ageEverything sets every file's times to a fixed past instant, so any file
// written afterwards shows up with a different mtime.
func (e *piEnv) ageEverything() {
	e.t.Helper()
	old := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	err := filepath.WalkDir(e.root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		return os.Chtimes(path, old, old)
	})
	if err != nil {
		e.t.Fatal(err)
	}
}

// --- install -------------------------------------------------------------------

func TestRemoteInstallFresh(t *testing.T) {
	t.Parallel()
	e := newPiEnv(t)
	r := e.install()
	if r.code != 0 {
		t.Fatalf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	want := []string{
		"useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin meatgeek",
		"udevadm control --reload",
		"udevadm trigger",
		"udevadm settle",
		"systemctl daemon-reload",
		"systemctl enable meatgeek-controller.service",
		"systemctl start meatgeek-controller.service",
		"systemctl enable meatgeek-wifi-watchdog.timer",
		"systemctl start meatgeek-wifi-watchdog.timer",
	}
	if got := callStrings(systemWrites(r.calls)); strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Errorf("system changes:\n got:\n  %s\nwant:\n  %s", strings.Join(got, "\n  "), strings.Join(want, "\n  "))
	}
	for _, c := range r.calls {
		if strings.Contains(c.String(), "meatgeek-pusher.service") && c.tool == "systemctl" && !strings.HasPrefix(c.args[0], "is-") {
			t.Errorf("install touched the pusher's service: %s", c)
		}
	}
	// Installed files and modes.
	for rel, mode := range map[string]fs.FileMode{
		"/usr/local/bin/meatgeek-controller":                 0o755,
		"/usr/local/bin/meatgeek-pusher":                     0o755,
		"/etc/udev/rules.d/99-meatgeek.rules":                0o644,
		"/etc/systemd/system/meatgeek-controller.service":    0o644,
		"/etc/meatgeek-controller/env":                       0o644,
		"/etc/systemd/system/meatgeek-pusher.service":        0o644,
		"/usr/local/sbin/meatgeek-wifi-watchdog":             0o755,
		"/etc/systemd/system/meatgeek-wifi-watchdog.service": 0o644,
		"/etc/systemd/system/meatgeek-wifi-watchdog.timer":   0o644,
		"/etc/modules-load.d/meatgeek.conf":                  0o644,
		"/var/lib/meatgeek-pusher":                           fs.ModeDir | 0o700,
		"/usr/local/bin/meatgeek-otelcol":                    0o755,
		"/etc/meatgeek-otelcol/config.yaml":                  0o644,
		"/etc/systemd/system/meatgeek-otelcol.service":       0o644,
		"/var/lib/meatgeek-otelcol":                          fs.ModeDir | 0o700,
		"/var/lib/meatgeek-otelcol/identity":                 fs.ModeDir | 0o700,
		telemetryPEMPath:                                     0o600,
	} {
		info, err := os.Stat(filepath.Join(e.root, rel))
		if err != nil {
			t.Errorf("%s: %v", rel, err)
			continue
		}
		if info.Mode() != mode {
			t.Errorf("%s: mode %v, want %v", rel, info.Mode(), mode)
		}
	}
	if got := e.read("/etc/modules-load.d/meatgeek.conf"); got != "i2c-dev\n" {
		t.Errorf("modules-load: %q", got)
	}
	// The controller, started in this phase, tags its telemetry with the
	// Device id (#591).
	if got := e.read("/etc/meatgeek-controller/env"); got != "MEATGEEK_DEVICE_ID="+derivedID+"\n" {
		t.Errorf("controller env: %q", got)
	}
	// The state dirs and the telemetry key belong to the service user;
	// identity init ran as it.
	wantChown := []string{
		"chown meatgeek:meatgeek " + filepath.Join(e.root, "/var/lib/meatgeek-pusher"),
		"chown meatgeek:meatgeek " + filepath.Join(e.root, "/var/lib/meatgeek-otelcol") + " " +
			filepath.Join(e.root, "/var/lib/meatgeek-otelcol/identity"),
		"chown meatgeek:meatgeek " + filepath.Join(e.root, telemetryPEMPath) + ".new",
	}
	if got := callStrings(find(r.calls, func(c call) bool { return c.tool == "chown" })); strings.Join(got, "\n") != strings.Join(wantChown, "\n") {
		t.Errorf("chown:\n got: %v\nwant: %v", got, wantChown)
	}
	inits := find(r.calls, func(c call) bool { return c.tool == "runuser" && contains(c.args, "identity") })
	if len(inits) != 1 || strings.Join(inits[0].args, " ") != "-u meatgeek -- "+
		filepath.Join(e.root, "/usr/local/bin/meatgeek-pusher")+" identity init --device-id "+derivedID+
		" --state-dir "+filepath.Join(e.root, "/var/lib/meatgeek-pusher") {
		t.Errorf("identity init: %v", inits)
	}
	// The user exists before the udev rule that names its group.
	if i, j := indexOf(r.calls, "useradd"), indexOf(r.calls, "udevadm"); i < 0 || j < i {
		t.Errorf("useradd at %d, udevadm at %d", i, j)
	}
}

func indexOf(cs []call, tool string) int {
	for i, c := range cs {
		if c.tool == tool {
			return i
		}
	}
	return -1
}

// Only the certificate leaves the identity directory, in the bundle for the
// laptop to fetch; the key stays.
func TestRemoteInstallCopiesOnlyTheCertificate(t *testing.T) {
	t.Parallel()
	e := newPiEnv(t)
	if r := e.install(); r.code != 0 {
		t.Fatalf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	crt := filepath.Join(e.bundle, "device.crt")
	b, err := os.ReadFile(crt)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != "-----BEGIN CERTIFICATE-----\nFAKECERT-"+derivedID+"\n-----END CERTIFICATE-----\n" {
		t.Errorf("device.crt: %q", b)
	}
	if info, _ := os.Stat(crt); info.Mode() != 0o644 {
		t.Errorf("device.crt mode %v, want 0644", info.Mode())
	}
	// Nothing else new in the bundle, and nothing key-shaped anywhere outside
	// the identity directory.
	entries, _ := os.ReadDir(e.bundle)
	var names []string
	for _, en := range entries {
		names = append(names, en.Name())
	}
	if got := strings.Join(names, " "); got != "99-meatgeek.rules device.crt meatgeek-controller meatgeek-controller.service "+
		"meatgeek-otelcol meatgeek-otelcol.service meatgeek-otelcol.yaml meatgeek-pusher meatgeek-pusher.service "+
		"meatgeek-wifi-watchdog.service meatgeek-wifi-watchdog.sh meatgeek-wifi-watchdog.timer remote-install.sh telemetry.crt" {
		t.Errorf("bundle: %s", got)
	}
	identityDir := filepath.Join(e.root, "var/lib/meatgeek-pusher/identity")
	pem := filepath.Join(e.root, telemetryPEMPath)
	_ = filepath.WalkDir(e.root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || filepath.Dir(path) == identityDir || path == pem {
			return nil
		}
		if b, _ := os.ReadFile(path); bytes.Contains(b, []byte("FAKEKEYMATERIAL")) || bytes.Contains(b, []byte("PRIVATE KEY-----\nMII")) {
			t.Errorf("a key was copied to %s", path)
		}
		return nil
	})
}

func TestRemoteInstallRefusesAKeyFromIdentityInit(t *testing.T) {
	t.Parallel()
	e := newPiEnv(t)
	r := e.install("FAKE_PRINT_KEY=1")
	if r.code != 1 || !strings.Contains(r.stderr, "did not print a certificate") {
		t.Errorf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	for _, f := range []string{"device.crt", "device.crt.tmp"} {
		if _, err := os.Stat(filepath.Join(e.bundle, f)); err == nil {
			t.Errorf("%s left in the bundle", f)
		}
	}
	if got := find(r.calls, func(c call) bool { return c.tool == "systemctl" && c.args[0] == "start" }); len(got) != 0 {
		t.Errorf("started the controller after a failed identity init: %v", got)
	}
}

func TestRemoteInstallTwiceChangesNothing(t *testing.T) {
	t.Parallel()
	e := newPiEnv(t)
	if r := e.install(); r.code != 0 {
		t.Fatalf("first run: exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	key := e.read("/var/lib/meatgeek-pusher/identity/device.key")
	e.ageEverything()
	before := e.snapshot()

	r := e.install()
	if r.code != 0 {
		t.Fatalf("second run: exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	if w := systemWrites(r.calls); len(w) != 0 {
		t.Errorf("the second run changed the system:\n  %s", strings.Join(callStrings(w), "\n  "))
	}
	after := e.snapshot()
	for path, b := range before {
		if a, ok := after[path]; !ok {
			t.Errorf("%s was removed", path)
		} else if a != b {
			t.Errorf("%s changed: %+v → %+v", path, b, a)
		}
	}
	for path := range after {
		if _, ok := before[path]; !ok {
			t.Errorf("%s was created", path)
		}
	}
	if got := e.read("/var/lib/meatgeek-pusher/identity/device.key"); got != key {
		t.Errorf("the second run replaced the key")
	}
	if strings.Contains(r.stderr, "installed /") {
		t.Errorf("the second run says it installed something:\n%s", r.stderr)
	}
}

func TestRemoteInstallNewControllerRestartsIt(t *testing.T) {
	t.Parallel()
	e := newPiEnv(t)
	if r := e.install(); r.code != 0 {
		t.Fatalf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	e.writeBundle("meatgeek-controller", "controller v2\n", 0o755)
	r := e.install()
	if r.code != 0 {
		t.Fatalf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	if got := callStrings(systemWrites(r.calls)); strings.Join(got, "|") != "systemctl restart meatgeek-controller.service" {
		t.Errorf("system changes: %v", got)
	}
	if got := e.read("/usr/local/bin/meatgeek-controller"); got != "controller v2\n" {
		t.Errorf("controller: %q", got)
	}
}

// #554: the installed watchdog is the repository's script; a changed
// watchdog unit is installed and the timer restarted; a changed script is
// installed with no restart; nothing else is touched.
func TestRemoteInstallWifiWatchdog(t *testing.T) {
	t.Parallel()
	e := newPiEnv(t)
	if r := e.install(); r.code != 0 {
		t.Fatalf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	if got, want := e.read("/usr/local/sbin/meatgeek-wifi-watchdog"), string(mustRead(t, watchdogScript)); got != want {
		t.Error("the installed watchdog is not the repository's script")
	}
	for _, change := range []struct {
		file, installed string
		want            []string
	}{
		{"meatgeek-wifi-watchdog.timer", "/etc/systemd/system/meatgeek-wifi-watchdog.timer",
			[]string{"systemctl daemon-reload", "systemctl restart meatgeek-wifi-watchdog.timer"}},
		{"meatgeek-wifi-watchdog.service", "/etc/systemd/system/meatgeek-wifi-watchdog.service",
			[]string{"systemctl daemon-reload", "systemctl restart meatgeek-wifi-watchdog.timer"}},
		// The timer runs the script afresh each minute: nothing to restart.
		{watchdogScript, "/usr/local/sbin/meatgeek-wifi-watchdog", nil},
	} {
		content := string(mustRead(t, change.file)) + "# changed\n"
		e.writeBundle(change.file, content, 0o644)
		r := e.install()
		if r.code != 0 {
			t.Fatalf("%s changed: exit %d\nstderr:\n%s", change.file, r.code, r.stderr)
		}
		if got := callStrings(systemWrites(r.calls)); strings.Join(got, "|") != strings.Join(change.want, "|") {
			t.Errorf("%s changed: system changes %v, want %v", change.file, got, change.want)
		}
		if got := e.read(change.installed); got != content {
			t.Errorf("%s changed: %s was not replaced", change.file, change.installed)
		}
	}
	info, err := os.Stat(filepath.Join(e.root, "/usr/local/sbin/meatgeek-wifi-watchdog"))
	if err != nil || info.Mode() != 0o755 {
		t.Errorf("the replaced watchdog: %v, %v", info, err)
	}
}

func TestRemoteInstallI2COff(t *testing.T) {
	t.Parallel()
	for _, debianFirmware := range []bool{false, true} {
		t.Run("raspi-firmware="+strconv.FormatBool(debianFirmware), func(t *testing.T) {
			e := newPiEnv(t)
			if err := os.Remove(filepath.Join(e.root, "dev/i2c-1")); err != nil {
				t.Fatal(err)
			}
			if debianFirmware {
				e.write("etc/default/raspi-firmware", "", 0o644)
			}
			for run := 1; run <= 2; run++ {
				r := e.install()
				if r.code != 4 || !strings.Contains(r.stderr, "I2C was off; reboot the Pi (`sudo reboot`) and run the same command again") {
					t.Fatalf("run %d: exit %d\nstderr:\n%s", run, r.code, r.stderr)
				}
				if got := find(r.calls, func(c call) bool { return c.tool == "modprobe" }); len(got) != 1 || got[0].String() != "modprobe i2c-dev" {
					t.Errorf("run %d: modprobe: %v", run, got)
				}
				// Stops before the units, the identity and the controller.
				for _, c := range r.calls {
					if c.tool == "runuser" || (c.tool == "systemctl" && !strings.HasPrefix(c.args[0], "is-")) {
						t.Errorf("run %d: %s after I2C was found off", run, c)
					}
				}
			}
			if got := e.read("boot/firmware/config.txt"); got != "[all]\nkernel=vmlinuz\ndtparam=i2c_arm=on\n" {
				t.Errorf("config.txt:\n%s", got)
			}
			if got := e.read("etc/modules-load.d/meatgeek.conf"); got != "i2c-dev\n" {
				t.Errorf("modules-load: %q", got)
			}
			if debianFirmware {
				if got := e.read("etc/default/raspi-firmware-custom"); got != "dtparam=i2c_arm=on\n" {
					t.Errorf("raspi-firmware-custom: %q", got)
				}
			} else if e.exists("etc/default/raspi-firmware-custom") {
				t.Errorf("wrote raspi-firmware-custom without raspi-firmware")
			}

			// After the reboot the bus is there, and the same command carries on.
			e.write("dev/i2c-1", "", 0o644)
			r := e.install()
			if r.code != 0 {
				t.Fatalf("after the reboot: exit %d\nstderr:\n%s", r.code, r.stderr)
			}
			if got := e.read("boot/firmware/config.txt"); strings.Count(got, "dtparam=i2c_arm=on") != 1 {
				t.Errorf("config.txt after the reboot:\n%s", got)
			}
		})
	}
}

func TestRemoteInstallI2CConfigWithoutTrailingNewline(t *testing.T) {
	t.Parallel()
	e := newPiEnv(t)
	if err := os.Remove(filepath.Join(e.root, "dev/i2c-1")); err != nil {
		t.Fatal(err)
	}
	e.write("boot/firmware/config.txt", "[all]\nkernel=vmlinuz", 0o755)
	if r := e.install(); r.code != 4 {
		t.Fatalf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	if got := e.read("boot/firmware/config.txt"); got != "[all]\nkernel=vmlinuz\ndtparam=i2c_arm=on\n" {
		t.Errorf("config.txt: %q", got)
	}
}

// --- Wi-Fi retries (#531) ------------------------------------------------------

// fakeNmcli stands in for NetworkManager's nmcli, answering only the three
// calls remote-install.sh makes, in the forms the real nmcli (1.42+) takes:
//
//	nmcli -g UUID,TYPE,NAME connection show
//	nmcli -g connection.autoconnect-retries connection show uuid <uuid>
//	nmcli connection modify uuid <uuid> connection.autoconnect-retries <n>
//
// The connections are the lines of $FAKE_DIR/nm_connections, already in -g
// form: fields joined by ':', a ':' inside a field escaped as '\:', as the
// real -g output escapes it. A connection's retries start at
// $FAKE_DIR/nm_retries_<uuid> (default -1, NetworkManager's default) and a
// modify stores them in $FAKE_STATE. With $FAKE_DIR/nm_down it answers as
// nmcli does when NetworkManager is not running (exit 8); with
// FAKE_NM_LIST_RC the list fails with that code (3 is nmcli's timeout), and
// with FAKE_NM_MODIFY_RC a modify fails with that code. An unknown uuid is exit
// 10, as in nmcli; any other call is exit 64.
const fakeNmcli = `#!/usr/bin/env bash
set -u
` + logLine + `
if [[ -f "$FAKE_DIR/nm_down" ]]; then
  echo "Error: NetworkManager is not running." >&2
  exit 8
fi
known() { [[ -f "$FAKE_DIR/nm_connections" ]] && grep -q "^$1:" "$FAKE_DIR/nm_connections"; }
retries() {
  if [[ -f "$FAKE_STATE/nm_retries_$1" ]]; then cat "$FAKE_STATE/nm_retries_$1"
  elif [[ -f "$FAKE_DIR/nm_retries_$1" ]]; then cat "$FAKE_DIR/nm_retries_$1"
  else echo -1; fi
}
case "$*" in
  "-g UUID,TYPE,NAME connection show")
    if [[ -n "${FAKE_NM_LIST_RC:-}" ]]; then
      echo "Error: Timeout expired (3 seconds)" >&2
      exit "$FAKE_NM_LIST_RC"
    fi
    cat "$FAKE_DIR/nm_connections" 2>/dev/null
    exit 0 ;;
  "-g connection.autoconnect-retries connection show uuid "*)
    known "$6" || { echo "Error: $6 - no such connection profile." >&2; exit 10; }
    retries "$6"
    exit 0 ;;
  "connection modify uuid "*" connection.autoconnect-retries "*)
    [[ $# -eq 6 ]] || { echo "fake nmcli: unexpected $*" >&2; exit 64; }
    known "$4" || { echo "Error: unknown connection '$4'." >&2; exit 10; }
    if [[ -n "${FAKE_NM_MODIFY_RC:-}" ]]; then
      echo "Error: Failed to modify connection '$4': Insufficient privileges." >&2
      exit "$FAKE_NM_MODIFY_RC"
    fi
    echo "$6" >"$FAKE_STATE/nm_retries_$4"
    exit 0 ;;
esac
echo "fake nmcli: unexpected $*" >&2
exit 64
`

const (
	homeUUID   = "0a1b2c3d-0000-4000-8000-000000000001"
	cabinUUID  = "0a1b2c3d-0000-4000-8000-000000000002"
	wiredUUID  = "0a1b2c3d-0000-4000-8000-000000000003"
	alreadyOne = "0a1b2c3d-0000-4000-8000-000000000004"
)

// withNetworkManager puts the fake nmcli on PATH with the given connections
// (lines in -g form).
func (e *piEnv) withNetworkManager(connections ...string) {
	e.t.Helper()
	if err := os.WriteFile(filepath.Join(e.bin, "nmcli"), []byte(fakeNmcli), 0o755); err != nil {
		e.t.Fatal(err)
	}
	if len(connections) > 0 {
		if err := os.WriteFile(filepath.Join(e.fixtures, "nm_connections"), []byte(strings.Join(connections, "\n")+"\n"), 0o644); err != nil {
			e.t.Fatal(err)
		}
	}
}

func (e *piEnv) nmRetries(uuid string) string {
	e.t.Helper()
	b, err := os.ReadFile(filepath.Join(e.state, "nm_retries_"+uuid))
	if errors.Is(err, os.ErrNotExist) {
		return "(unchanged)"
	}
	if err != nil {
		e.t.Fatal(err)
	}
	return strings.TrimSpace(string(b))
}

func nmModifies(cs []call) []string {
	return callStrings(find(cs, func(c call) bool {
		return c.tool == "nmcli" && len(c.args) > 1 && c.args[1] == "modify"
	}))
}

// Every Wi-Fi connection retries forever, so a short drop never leaves the
// Device offline; other connections are not touched.
func TestRemoteInstallWifiRetriesForever(t *testing.T) {
	t.Parallel()
	e := newPiEnv(t)
	e.withNetworkManager(
		homeUUID+":802-11-wireless:Home",
		wiredUUID+":802-3-ethernet:Wired connection 1",
		cabinUUID+`:802-11-wireless:Cabin\:5G`,
	)
	r := e.install()
	if r.code != 0 {
		t.Fatalf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	want := []string{
		"nmcli connection modify uuid " + homeUUID + " connection.autoconnect-retries 0",
		"nmcli connection modify uuid " + cabinUUID + " connection.autoconnect-retries 0",
	}
	if got := nmModifies(r.calls); strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Errorf("modifies:\n got:\n  %s\nwant:\n  %s", strings.Join(got, "\n  "), strings.Join(want, "\n  "))
	}
	for uuid, want := range map[string]string{homeUUID: "0", cabinUUID: "0", wiredUUID: "(unchanged)"} {
		if got := e.nmRetries(uuid); got != want {
			t.Errorf("%s retries %s, want %s", uuid, got, want)
		}
	}
	for _, msg := range []string{
		"Wi-Fi connection 'Home' now retries forever (connection.autoconnect-retries 0)",
		"Wi-Fi connection 'Cabin:5G' now retries forever (connection.autoconnect-retries 0)",
	} {
		if !strings.Contains(r.stderr, msg) {
			t.Errorf("stderr lacks %q:\n%s", msg, r.stderr)
		}
	}
	if strings.Contains(r.stderr, "Wired connection 1") {
		t.Errorf("stderr names the wired connection:\n%s", r.stderr)
	}
	// After the controller is running, so a failure here leaves the Device
	// reading temperatures; before the final line.
	if i, j := indexOf(r.calls, "runuser"), indexOf(r.calls, "nmcli"); i < 0 || j < i {
		t.Errorf("identity init at %d, nmcli at %d", i, j)
	}
}

func TestRemoteInstallWifiRetriesTwiceChangesNothing(t *testing.T) {
	t.Parallel()
	e := newPiEnv(t)
	e.withNetworkManager(homeUUID+":802-11-wireless:Home", alreadyOne+":802-11-wireless:Set by hand")
	if err := os.WriteFile(filepath.Join(e.fixtures, "nm_retries_"+alreadyOne), []byte("0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	r := e.install()
	if r.code != 0 {
		t.Fatalf("first run: exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	// The one set by hand (as on meatgeek-proto1) is left as it is.
	if got, want := nmModifies(r.calls), []string{"nmcli connection modify uuid " + homeUUID + " connection.autoconnect-retries 0"}; strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Errorf("first run modifies: %v, want %v", got, want)
	}
	if !strings.Contains(r.stderr, "Wi-Fi connection 'Set by hand' already retries forever") {
		t.Errorf("first run stderr:\n%s", r.stderr)
	}

	r = e.install()
	if r.code != 0 {
		t.Fatalf("second run: exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	if w := systemWrites(r.calls); len(w) != 0 {
		t.Errorf("the second run changed the system:\n  %s", strings.Join(callStrings(w), "\n  "))
	}
	for _, name := range []string{"Home", "Set by hand"} {
		if !strings.Contains(r.stderr, "Wi-Fi connection '"+name+"' already retries forever") {
			t.Errorf("second run stderr lacks %s:\n%s", name, r.stderr)
		}
	}
}

// A Pi without NetworkManager, with it stopped, or with no Wi-Fi connection
// is left alone and the install still succeeds, saying why.
func TestRemoteInstallWifiRetriesLeftAlone(t *testing.T) {
	t.Parallel()
	for name, tc := range map[string]struct {
		setup func(e *piEnv)
		says  string
	}{
		"no nmcli": {
			setup: func(*piEnv) {},
			says:  "NetworkManager (nmcli) is not installed; Wi-Fi retries left as they are",
		},
		"NetworkManager not running": {
			setup: func(e *piEnv) {
				e.withNetworkManager(homeUUID + ":802-11-wireless:Home")
				if err := os.WriteFile(filepath.Join(e.fixtures, "nm_down"), nil, 0o644); err != nil {
					t.Fatal(err)
				}
			},
			says: "NetworkManager is not running (nmcli exit 8); Wi-Fi retries left as they are",
		},
		"no connections": {
			setup: func(e *piEnv) { e.withNetworkManager() },
			says:  "NetworkManager has no Wi-Fi connection; nothing to set",
		},
		"only wired": {
			setup: func(e *piEnv) { e.withNetworkManager(wiredUUID + ":802-3-ethernet:Wired connection 1") },
			says:  "NetworkManager has no Wi-Fi connection; nothing to set",
		},
	} {
		t.Run(name, func(t *testing.T) {
			e := newPiEnv(t)
			tc.setup(e)
			r := e.install()
			if r.code != 0 {
				t.Fatalf("exit %d\nstderr:\n%s", r.code, r.stderr)
			}
			if !strings.Contains(r.stderr, tc.says) {
				t.Errorf("stderr lacks %q:\n%s", tc.says, r.stderr)
			}
			if got := nmModifies(r.calls); len(got) != 0 {
				t.Errorf("modified: %v", got)
			}
			if !strings.Contains(r.stderr, "installed; the controller is running") {
				t.Errorf("the install did not finish:\n%s", r.stderr)
			}
		})
	}
}

// A modify that fails fails the install (exit 1) and names the connection and
// the command; the controller is already running, and a second run retries.
func TestRemoteInstallWifiRetriesModifyFails(t *testing.T) {
	t.Parallel()
	e := newPiEnv(t)
	e.withNetworkManager(homeUUID + ":802-11-wireless:Home")
	r := e.install("FAKE_NM_MODIFY_RC=4")
	if r.code != 1 {
		t.Fatalf("exit %d, want 1\nstderr:\n%s", r.code, r.stderr)
	}
	want := "could not set Wi-Fi connection 'Home' to retry forever (nmcli exit 4); run: sudo nmcli connection modify uuid " + homeUUID + " connection.autoconnect-retries 0"
	if !strings.Contains(r.stderr, want) {
		t.Errorf("stderr lacks %q:\n%s", want, r.stderr)
	}
	if strings.Contains(r.stderr, "installed; the controller is running") {
		t.Errorf("reported success after a failed modify:\n%s", r.stderr)
	}
	if got := e.nmRetries(homeUUID); got != "(unchanged)" {
		t.Errorf("retries %s", got)
	}

	r = e.install()
	if r.code != 0 {
		t.Fatalf("second run: exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	if got := e.nmRetries(homeUUID); got != "0" {
		t.Errorf("after the second run retries %s, want 0", got)
	}
}

// Only nmcli's exit 8 means NetworkManager is not running. A list that fails
// any other way (a timeout, here) is a failure, never "left alone".
func TestRemoteInstallWifiRetriesListFails(t *testing.T) {
	t.Parallel()
	e := newPiEnv(t)
	e.withNetworkManager(homeUUID + ":802-11-wireless:Home")
	r := e.install("FAKE_NM_LIST_RC=3")
	if r.code != 1 {
		t.Fatalf("exit %d, want 1\nstderr:\n%s", r.code, r.stderr)
	}
	want := "could not list NetworkManager's connections (nmcli exit 3); run: sudo nmcli -g UUID,TYPE,NAME connection show"
	if !strings.Contains(r.stderr, want) {
		t.Errorf("stderr lacks %q:\n%s", want, r.stderr)
	}
	for _, bad := range []string{"is not running", "installed; the controller is running"} {
		if strings.Contains(r.stderr, bad) {
			t.Errorf("stderr says %q:\n%s", bad, r.stderr)
		}
	}
	if got := nmModifies(r.calls); len(got) != 0 {
		t.Errorf("modified: %v", got)
	}
}

// A connection whose retries cannot be read is a failure, not "already set".
func TestRemoteInstallWifiRetriesUnreadable(t *testing.T) {
	t.Parallel()
	e := newPiEnv(t)
	e.withNetworkManager(homeUUID + ":802-11-wireless:Home")
	// The connection is deleted between the list and the show: the show
	// answers "no such connection profile".
	brokenShow := strings.Replace(fakeNmcli, `known "$6" ||`, `false ||`, 1)
	if brokenShow == fakeNmcli {
		t.Fatal("the fake nmcli no longer has the show's lookup")
	}
	if err := os.WriteFile(filepath.Join(e.bin, "nmcli"), []byte(brokenShow), 0o755); err != nil {
		t.Fatal(err)
	}
	r := e.install()
	if r.code != 1 || !strings.Contains(r.stderr, "could not read connection.autoconnect-retries of Wi-Fi connection 'Home' (nmcli exit 10)") {
		t.Errorf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	if got := nmModifies(r.calls); len(got) != 0 {
		t.Errorf("modified: %v", got)
	}
}

// --- start ---------------------------------------------------------------------

// registered is a pusher that has already registered with DPS.
func (e *piEnv) registered() {
	e.t.Helper()
	e.write("var/lib/meatgeek-pusher/identity/assignment.json", `{"assignedHub":"hub","deviceId":"x"}`, 0o644)
}

func installed(t *testing.T) *piEnv {
	t.Helper()
	e := newPiEnv(t)
	if r := e.install(); r.code != 0 {
		t.Fatalf("install: exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	return e
}

func TestRemoteStartWaitsForRegistration(t *testing.T) {
	t.Parallel()
	e := installed(t)
	r := e.start("FAKE_ASSIGN_AFTER=2", "FAKE_CLAIM_AFTER=3")
	want := "MEATGEEK-CLAIM-BEGIN\n" + unclaimedLine + "\nMEATGEEK-CLAIM-END\n" +
		"meatgeek-controller.service: active\nmeatgeek-pusher.service: active\nmeatgeek-otelcol.service: active\n"
	if r.code != 0 || r.stdout != want {
		t.Fatalf("exit %d, stdout:\n%s\nwant:\n%s\nstderr:\n%s", r.code, r.stdout, want, r.stderr)
	}
	sleeps := find(r.calls, func(c call) bool { return c.tool == "sleep" })
	if len(sleeps) != 3 {
		t.Errorf("polled %d times, want 3", len(sleeps))
	}
	for _, s := range sleeps {
		if s.String() != "sleep 1" {
			t.Errorf("poll: %s", s)
		}
	}
	// The collector first, so the pusher's first spans have somewhere to go;
	// each enabled, then restarted (which also starts a stopped unit), then wait.
	writes := callStrings(systemWrites(r.calls))
	if strings.Join(writes, "|") != "systemctl enable meatgeek-otelcol.service|systemctl restart meatgeek-otelcol.service|"+
		"systemctl enable meatgeek-pusher.service|systemctl restart meatgeek-pusher.service" {
		t.Errorf("system changes: %v", writes)
	}
	if i, j := indexOf(r.calls, "systemctl"), indexOf(r.calls, "sleep"); j < i {
		t.Errorf("waited before starting the pusher")
	}
	if e.exists(remoteDir) {
		t.Errorf("%s was not removed", remoteDir)
	}
}

func TestRemoteStartEnvFile(t *testing.T) {
	t.Parallel()
	e := installed(t)
	// A connection-string env file from before DPS mode is replaced whole.
	e.registered()
	e.write("etc/meatgeek-pusher/env", "IOTHUB_CONNECTION_STRING=HostName=x;DeviceId=y;SharedAccessKey=c2VjcmV0\n", 0o600)
	r := e.start()
	if r.code != 0 {
		t.Fatalf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	want := "MEATGEEK_DPS_ID_SCOPE=" + idScope + "\nMEATGEEK_DEVICE_ID=" + derivedID +
		"\nMEATGEEK_STATE_DIR=/var/lib/meatgeek-pusher\nDEVICE_URL=http://localhost:3000\n"
	got := e.read("etc/meatgeek-pusher/env")
	if got != want {
		t.Errorf("env file:\n%s\nwant:\n%s", got, want)
	}
	if strings.Contains(got, "IOTHUB_CONNECTION_STRING") {
		t.Errorf("env file has IOTHUB_CONNECTION_STRING")
	}
	info, err := os.Stat(filepath.Join(e.root, "etc/meatgeek-pusher/env"))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode() != 0o640 {
		t.Errorf("env file mode %v, want 0640", info.Mode())
	}
	if got := find(r.calls, func(c call) bool { return c.tool == "chown" && strings.Contains(c.String(), "meatgeek-pusher") }); len(got) != 1 ||
		got[0].String() != "chown root:meatgeek "+filepath.Join(e.root, "etc/meatgeek-pusher/env") {
		t.Errorf("chown: %v", got)
	}
}

func TestRemoteStartAgainRestartsThePusher(t *testing.T) {
	t.Parallel()
	e := installed(t)
	e.registered()
	if r := e.start(); r.code != 0 {
		t.Fatalf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	// onboard-pi.sh copies the bundle again on its next run.
	e.writeBundle(remoteScript, string(mustRead(t, remoteScript)), 0o644)
	env := filepath.Join(e.root, "etc/meatgeek-pusher/env")
	collectorEnv := filepath.Join(e.root, "etc/meatgeek-otelcol/env")
	old := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	for _, f := range []string{env, collectorEnv} {
		if err := os.Chtimes(f, old, old); err != nil {
			t.Fatal(err)
		}
	}
	r := e.start()
	if r.code != 0 {
		t.Fatalf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	if got := callStrings(systemWrites(r.calls)); strings.Join(got, "|") != "systemctl restart meatgeek-otelcol.service|systemctl restart meatgeek-pusher.service" {
		t.Errorf("system changes on the second start: %v", got)
	}
	for _, f := range []string{env, collectorEnv} {
		if info, _ := os.Stat(f); !info.ModTime().Equal(old) {
			t.Errorf("the unchanged env file %s was rewritten", f)
		}
	}
}

// Partial failure, order and retry: the collector is (re)started before the
// pusher. When it does not come up, start stops with the pusher untouched,
// and a re-run once it is fixed starts both.
func TestRemoteStartCollectorFailsThenRetries(t *testing.T) {
	t.Parallel()
	e := installed(t)
	e.registered()
	fail := filepath.Join(e.state, "meatgeek-otelcol.service.fail")
	if err := os.WriteFile(fail, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	r := e.start()
	if r.code == 0 {
		t.Fatalf("exit 0 with the collector down\nstderr:\n%s", r.stderr)
	}
	if got := find(r.calls, func(c call) bool {
		return c.tool == "systemctl" && strings.Contains(c.String(), "meatgeek-pusher.service")
	}); len(got) != 0 {
		t.Errorf("touched the pusher: %v", got)
	}
	if err := os.Remove(fail); err != nil {
		t.Fatal(err)
	}
	e.writeBundle(remoteScript, string(mustRead(t, remoteScript)), 0o644)
	r = e.start()
	if r.code != 0 {
		t.Fatalf("retry: exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	if got := callStrings(systemWrites(r.calls)); strings.Join(got, "|") !=
		"systemctl restart meatgeek-otelcol.service|systemctl enable meatgeek-pusher.service|systemctl restart meatgeek-pusher.service" {
		t.Errorf("retry: system changes: %v", got)
	}
}

func mustRead(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// After a restart the pusher replaces an expired code when it reads its twin;
// until then claim-code says expired, and the wait goes on.
func TestRemoteStartWaitsPastAnExpiredCode(t *testing.T) {
	t.Parallel()
	e := installed(t)
	r := e.start("FAKE_ASSIGN_AFTER=0", "FAKE_EXPIRED_UNTIL=4")
	if r.code != 0 || !strings.Contains(r.stdout, unclaimedLine) || strings.Contains(r.stdout, "expired") {
		t.Fatalf("exit %d, stdout:\n%s\nstderr:\n%s", r.code, r.stdout, r.stderr)
	}
	if n := len(find(r.calls, func(c call) bool { return c.tool == "sleep" })); n != 4 {
		t.Errorf("polled %d times, want 4", n)
	}
}

func TestRemoteStartClaimed(t *testing.T) {
	t.Parallel()
	e := installed(t)
	claimed := `{"deviceId":"meatgeek-abcdef12","state":"claimed"}`
	if err := os.WriteFile(filepath.Join(e.fixtures, "claim.out"), []byte(claimed+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	r := e.start("FAKE_ASSIGN_AFTER=0")
	if r.code != 0 || !strings.Contains(r.stdout, "MEATGEEK-CLAIM-BEGIN\n"+claimed+"\nMEATGEEK-CLAIM-END\n") {
		t.Errorf("exit %d, stdout:\n%s", r.code, r.stdout)
	}
}

func TestRemoteStartTimesOut(t *testing.T) {
	t.Parallel()
	e := installed(t)
	r := e.start() // never registers
	if r.code != 5 || strings.Contains(r.stdout, "MEATGEEK-CLAIM") {
		t.Fatalf("exit %d, stdout:\n%s\nstderr:\n%s", r.code, r.stdout, r.stderr)
	}
	if n := len(find(r.calls, func(c call) bool { return c.tool == "sleep" })); n != 120 {
		t.Errorf("polled %d times, want 120", n)
	}
	j := find(r.calls, func(c call) bool { return c.tool == "journalctl" })
	if len(j) != 1 || j[0].String() != "journalctl -u meatgeek-pusher.service -n 30 --no-pager" {
		t.Errorf("journalctl: %v", j)
	}
	if !strings.Contains(r.stderr, "did not register within 120 s") || !strings.Contains(r.stderr, "DPS registration refused (401)") {
		t.Errorf("stderr:\n%s", r.stderr)
	}
	if e.exists(remoteDir) {
		t.Errorf("%s was not removed after the timeout", remoteDir)
	}
}

func TestRemoteUsage(t *testing.T) {
	t.Parallel()
	for name, args := range map[string][]string{
		"no phase":           nil,
		"unknown phase":      {"uninstall", "--device-id", derivedID},
		"no device id":       {"install"},
		"bad device id":      {"install", "--device-id", "x;reboot"},
		"start without zone": {"start", "--device-id", derivedID},
		"bad scope":          {"start", "--device-id", derivedID, "--id-scope", "0ne;x"},
		"no telemetry app":   startArgs()[:5],
		"bad tenant":         withArg(startArgs(), "--tenant-id", "not-a-uuid"),
		"bad client":         withArg(startArgs(), "--client-id", "aaaaaaaa-bbbb"),
		"http endpoint":      withArg(startArgs(), "--traces-endpoint", "http://x.example/v1/traces"),
		"newline in url":     withArg(startArgs(), "--logs-endpoint", logsEndpoint+"\nAZURE_CLIENT_ID=x"),
		"space in url":       withArg(startArgs(), "--metrics-endpoint", metricsEndpoint+" x"),
		"extra argument":     {"install", "--device-id", derivedID, "now"},
	} {
		t.Run(name, func(t *testing.T) {
			e := newPiEnv(t)
			r := e.run(nil, args...)
			if r.code != 2 {
				t.Errorf("exit %d\nstderr:\n%s", r.code, r.stderr)
			}
			if len(r.calls) != 0 {
				t.Errorf("ran commands on a usage error: %v", r.calls)
			}
		})
	}
}

// --- the units -------------------------------------------------------------------

func TestUnits(t *testing.T) {
	t.Parallel()
	for _, unit := range []string{"meatgeek-controller.service", "meatgeek-pusher.service"} {
		s := string(mustRead(t, unit))
		for _, line := range []string{"User=meatgeek", "Group=meatgeek", "Restart=on-failure", "NoNewPrivileges=true", "WantedBy=multi-user.target"} {
			if !strings.Contains(s, "\n"+line+"\n") {
				t.Errorf("%s lacks %s", unit, line)
			}
		}
		if strings.Contains(s, "IOTHUB_CONNECTION_STRING") {
			t.Errorf("%s mentions IOTHUB_CONNECTION_STRING", unit)
		}
		if strings.Contains(s, "\nPrivateDevices=") {
			t.Errorf("%s hides /dev", unit)
		}
	}
	p := string(mustRead(t, "meatgeek-pusher.service"))
	for _, line := range []string{
		"After=network-online.target meatgeek-controller.service",
		"Wants=network-online.target meatgeek-controller.service",
		"StateDirectory=meatgeek-pusher",
		"StateDirectoryMode=0700",
		"EnvironmentFile=/etc/meatgeek-pusher/env",
		"ExecStart=/usr/local/bin/meatgeek-pusher",
	} {
		if !strings.Contains(p, "\n"+line+"\n") {
			t.Errorf("meatgeek-pusher.service lacks %s", line)
		}
	}
	if c := string(mustRead(t, "meatgeek-controller.service")); !strings.Contains(c, "\nExecStart=/usr/local/bin/meatgeek-controller\n") {
		t.Errorf("meatgeek-controller.service: wrong ExecStart")
	}
	// The controller saves the Device's temperature unit in STATE_DIRECTORY,
	// which StateDirectory= sets (internal/unitstore, #1009).
	if c := string(mustRead(t, "meatgeek-controller.service")); !strings.Contains(c, "\nStateDirectory=meatgeek-controller\n") {
		t.Errorf("meatgeek-controller.service lacks StateDirectory=meatgeek-controller")
	}
	rules := string(mustRead(t, "99-meatgeek.rules"))
	for _, want := range []string{`KERNEL=="spidev*", GROUP="meatgeek", MODE="0660"`, `KERNEL=="i2c-[0-9]*", GROUP="meatgeek", MODE="0660"`} {
		if !strings.Contains(rules, want) {
			t.Errorf("99-meatgeek.rules lacks %s", want)
		}
	}
}

// withArg is args with the value after flag replaced.
func withArg(args []string, flag, value string) []string {
	out := append([]string(nil), args...)
	for i := range out {
		if out[i] == flag {
			out[i+1] = value
		}
	}
	return out
}

// --- the telemetry collector (#584) ---------------------------------------------------

// readPEM returns each PEM block's type in the file at rel, and the first
// certificate.
func (e *piEnv) readPEM(rel string) (types []string, cert *x509.Certificate) {
	e.t.Helper()
	rest := []byte(e.read(rel))
	for {
		var b *pem.Block
		b, rest = pem.Decode(rest)
		if b == nil {
			return types, cert
		}
		types = append(types, b.Type)
		if b.Type == "CERTIFICATE" && cert == nil {
			c, err := x509.ParseCertificate(b.Bytes)
			if err != nil {
				e.t.Fatal(err)
			}
			cert = c
		}
	}
}

// The Device makes its own RSA key, as the service user; one PEM holds the key
// then the certificate, as azure_auth reads it; only the certificate goes to
// the bundle for the laptop.
func TestRemoteInstallTelemetryIdentity(t *testing.T) {
	t.Parallel()
	e := newPiEnv(t)
	r := e.install()
	if r.code != 0 {
		t.Fatalf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	gens := find(r.calls, func(c call) bool { return c.tool == "runuser" && contains(c.args, "openssl") })
	if len(gens) != 1 || strings.Join(gens[0].args[:4], " ") != "-u meatgeek -- openssl" ||
		!contains(gens[0].args, "rsa:2048") || !contains(gens[0].args, "/O=MeatGeek/CN="+derivedID) {
		t.Errorf("key generation: %v", gens)
	}
	types, cert := e.readPEM(telemetryPEMPath)
	if strings.Join(types, " ") != "PRIVATE KEY CERTIFICATE" {
		t.Fatalf("telemetry.pem holds %v, want the key then the certificate", types)
	}
	if _, ok := cert.PublicKey.(*rsa.PublicKey); !ok {
		t.Errorf("the telemetry key is %T, want RSA (Entra refuses ECDSA)", cert.PublicKey)
	}
	if cert.Subject.CommonName != derivedID {
		t.Errorf("certificate CN %q, want %q", cert.Subject.CommonName, derivedID)
	}
	if got := cert.NotAfter.Sub(cert.NotBefore); got < 3649*24*time.Hour {
		t.Errorf("certificate valid for %v, want 10 years", got)
	}
	crtTypes, crt := e.readPEM(remoteDir + "/telemetry.crt")
	if strings.Join(crtTypes, " ") != "CERTIFICATE" || !crt.Equal(cert) {
		t.Errorf("telemetry.crt holds %v, want only the Device's certificate", crtTypes)
	}
	for _, f := range []string{"telemetry.key.new", "telemetry.crt.new", "telemetry.pem.new"} {
		if e.exists("/var/lib/meatgeek-otelcol/identity/" + f) {
			t.Errorf("%s left behind", f)
		}
	}
	if strings.Contains(r.stdout+r.stderr, "PRIVATE KEY") {
		t.Errorf("the telemetry key reached the output")
	}

	// A re-run keeps the key, and hands the laptop the same certificate.
	pemBefore := e.read(telemetryPEMPath)
	e.writeBundle(remoteScript, string(mustRead(t, remoteScript)), 0o644)
	r = e.install()
	if r.code != 0 {
		t.Fatalf("second run: exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	if e.read(telemetryPEMPath) != pemBefore {
		t.Errorf("the second run replaced the telemetry key")
	}
	if got := find(r.calls, func(c call) bool { return c.tool == "runuser" && contains(c.args, "openssl") }); len(got) != 0 {
		t.Errorf("the second run made a key: %v", got)
	}
	if _, again := e.readPEM(remoteDir + "/telemetry.crt"); !again.Equal(cert) {
		t.Errorf("the second run handed over a different certificate")
	}
}

func TestRemoteInstallRefusesAnUnreadableTelemetryPEM(t *testing.T) {
	t.Parallel()
	e := newPiEnv(t)
	e.write(telemetryPEMPath, "not a pem\n", 0o600)
	r := e.install()
	if r.code != 1 || !strings.Contains(r.stderr, "holds no readable certificate") {
		t.Errorf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	if e.exists(remoteDir + "/telemetry.crt") {
		t.Errorf("telemetry.crt left in the bundle")
	}
}

func TestRemoteInstallNewCollectorIsInstalled(t *testing.T) {
	t.Parallel()
	e := installed(t)
	if got := e.read("/usr/local/bin/meatgeek-otelcol"); got != "collector v1\n" {
		t.Errorf("collector binary: %q", got)
	}
	if got, want := e.read("/etc/meatgeek-otelcol/config.yaml"), string(mustRead(t, collectorConfig)); got != want {
		t.Errorf("the installed config is not apps/collector/config.sample.yaml")
	}
	e.writeBundle(remoteScript, string(mustRead(t, remoteScript)), 0o644)
	e.writeBundle("meatgeek-otelcol", "collector v2\n", 0o755)
	if r := e.install(); r.code != 0 {
		t.Fatalf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	if got := e.read("/usr/local/bin/meatgeek-otelcol"); got != "collector v2\n" {
		t.Errorf("collector binary after an update: %q", got)
	}
}

func TestRemoteStartCollectorEnvFile(t *testing.T) {
	t.Parallel()
	e := installed(t)
	e.registered()
	r := e.start()
	if r.code != 0 {
		t.Fatalf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	want := "AZURE_TENANT_ID=" + tenantID + "\nAZURE_CLIENT_ID=" + telemetryAppID +
		"\nAZURE_CLIENT_CERTIFICATE_PATH=" + telemetryPEMPath +
		"\nAZURE_MONITOR_TRACES_ENDPOINT=" + tracesEndpoint +
		"\nAZURE_MONITOR_LOGS_ENDPOINT=" + logsEndpoint +
		"\nAZURE_MONITOR_METRICS_ENDPOINT=" + metricsEndpoint +
		"\nMEATGEEK_COLLECTOR_STORAGE=/var/lib/meatgeek-otelcol/queue\n"
	if got := e.read("etc/meatgeek-otelcol/env"); got != want {
		t.Errorf("collector env file:\n%s\nwant:\n%s", got, want)
	}
	info, err := os.Stat(filepath.Join(e.root, "etc/meatgeek-otelcol/env"))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode() != 0o640 {
		t.Errorf("collector env file mode %v, want 0640", info.Mode())
	}
	if got := find(r.calls, func(c call) bool { return c.tool == "chown" && strings.Contains(c.String(), "otelcol") }); len(got) != 1 ||
		got[0].String() != "chown root:meatgeek "+filepath.Join(e.root, "etc/meatgeek-otelcol/env") {
		t.Errorf("chown: %v", got)
	}
	// Every variable the installed config reads is set.
	for _, v := range []string{"AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_CERTIFICATE_PATH",
		"AZURE_MONITOR_TRACES_ENDPOINT", "AZURE_MONITOR_LOGS_ENDPOINT", "AZURE_MONITOR_METRICS_ENDPOINT",
		"MEATGEEK_COLLECTOR_STORAGE"} {
		if !strings.Contains(e.read("etc/meatgeek-otelcol/config.yaml"), "${env:"+v+"}") {
			t.Errorf("the config does not read %s", v)
		}
	}
}

func TestCollectorUnit(t *testing.T) {
	t.Parallel()
	u := string(mustRead(t, "meatgeek-otelcol.service"))
	for _, line := range []string{
		"User=meatgeek", "Group=meatgeek", "SupplementaryGroups=systemd-journal",
		"StateDirectory=meatgeek-otelcol", "StateDirectoryMode=0700",
		"EnvironmentFile=/etc/meatgeek-otelcol/env",
		"ExecStart=/usr/local/bin/meatgeek-otelcol --config=/etc/meatgeek-otelcol/config.yaml",
		"Restart=on-failure", "NoNewPrivileges=true", "WantedBy=multi-user.target",
	} {
		if !strings.Contains(u, "\n"+line+"\n") {
			t.Errorf("meatgeek-otelcol.service lacks %s", line)
		}
	}
	// Both services export to the collector on loopback, where its OTLP/HTTP
	// receiver listens.
	for _, unit := range []string{"meatgeek-controller.service", "meatgeek-pusher.service"} {
		if !strings.Contains(string(mustRead(t, unit)), "\nEnvironment=OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318\n") {
			t.Errorf("%s does not export to the local collector", unit)
		}
	}
	if !strings.Contains(string(mustRead(t, collectorConfig)), "endpoint: 127.0.0.1:4318") {
		t.Errorf("the collector config no longer receives OTLP/HTTP on 127.0.0.1:4318")
	}
}
