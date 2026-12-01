package deploy

// #554: meatgeek-wifi-watchdog.sh, run under dash and under bash against a
// temporary root (MEATGEEK_ROOT), with fake ip, ping, systemctl, modprobe,
// logger and date on PATH. The fake date is the only clock: each run reads
// the time the test wrote, so a "minute" passes when the test says so.

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
)

const watchdogScript = "meatgeek-wifi-watchdog.sh"

// t0 is when each test's first run happens (1 Dec 2026, 12:29 local).
const t0 = 1796156940

const gatewayIP = "192.168.68.1"

// fakeDate prints the test's time from $FAKE_STATE/now.
const fakeDate = `#!/usr/bin/env bash
set -u
` + logLine + `
cat "$FAKE_STATE/now"
`

// fakeIP prints $FAKE_STATE/route: the default route, or nothing.
const fakeIP = `#!/usr/bin/env bash
set -u
` + logLine + `
[[ "$*" == "-4 route show default" ]] || { echo "fake ip: unexpected $*" >&2; exit 64; }
cat "$FAKE_STATE/route" 2>/dev/null
exit 0
`

// fakePing answers when $FAKE_STATE/online exists.
const fakePing = `#!/usr/bin/env bash
set -u
` + logLine + `
[[ -f "$FAKE_STATE/online" ]]
`

// fakeModprobe fails a removal that names brcmfmac_wcc when
// $FAKE_STATE/no-wcc exists, as a kernel without that module does.
const fakeModprobe = `#!/usr/bin/env bash
set -u
` + logLine + `
if [[ -f "$FAKE_STATE/no-wcc" && "$*" == *brcmfmac_wcc* ]]; then
  exit 1
fi
exit 0
`

type watchdog struct {
	t                    *testing.T
	sh                   string
	root, bin, state, lg string
}

// shells are the shells the script must run under: dash (Debian's /bin/sh)
// and bash.
var shells = []string{"dash", "bash"}

// forEachShell runs the test once under each shell.
func forEachShell(t *testing.T, test func(t *testing.T, w *watchdog)) {
	t.Helper()
	for _, sh := range shells {
		t.Run(sh, func(t *testing.T) {
			t.Parallel()
			test(t, newWatchdog(t, sh))
		})
	}
}

// newWatchdog sets up a Pi whose default route goes through gatewayIP and
// whose gateway answers.
func newWatchdog(t *testing.T, sh string) *watchdog {
	t.Helper()
	shPath, err := exec.LookPath(sh)
	if err != nil {
		t.Fatalf("%s is not installed (apt-get install %s; brew install %s): %v", sh, sh, sh, err)
	}
	dir := t.TempDir()
	w := &watchdog{
		t:     t,
		sh:    shPath,
		root:  filepath.Join(dir, "root"),
		bin:   filepath.Join(dir, "bin"),
		state: filepath.Join(dir, "state"),
		lg:    filepath.Join(dir, "calls.log"),
	}
	for _, d := range []string{w.root, w.bin, w.state} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for name, script := range map[string]string{
		"date": fakeDate, "ip": fakeIP, "ping": fakePing, "modprobe": fakeModprobe,
		"systemctl": fakeRecorder, "logger": fakeRecorder,
	} {
		if err := os.WriteFile(filepath.Join(w.bin, name), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	linkHostTools(t, w.bin)
	w.route("default via " + gatewayIP + " dev wlan0 proto dhcp src 192.168.68.57 metric 600\n")
	w.online(true)
	return w
}

func (w *watchdog) route(r string) {
	w.t.Helper()
	if err := os.WriteFile(filepath.Join(w.state, "route"), []byte(r), 0o644); err != nil {
		w.t.Fatal(err)
	}
}

func (w *watchdog) online(on bool) {
	w.t.Helper()
	p := filepath.Join(w.state, "online")
	if on {
		if err := os.WriteFile(p, nil, 0o644); err != nil {
			w.t.Fatal(err)
		}
		return
	}
	if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
		w.t.Fatal(err)
	}
}

// run is one run of the script, as the timer starts it, at t0+at seconds.
// It returns the calls the script made.
func (w *watchdog) run(at int) []call {
	w.t.Helper()
	return w.runWithDate(strconv.Itoa(t0+at)+"\n", "+"+strconv.Itoa(at)+"s")
}

// runWithDate is one run of the script whose date +%s prints dateOut.
func (w *watchdog) runWithDate(dateOut, label string) []call {
	w.t.Helper()
	if err := os.WriteFile(filepath.Join(w.state, "now"), []byte(dateOut), 0o644); err != nil {
		w.t.Fatal(err)
	}
	cmd := exec.Command(w.sh, watchdogScript)
	cmd.Env = []string{
		"PATH=" + w.bin,
		"MEATGEEK_ROOT=" + w.root,
		"FAKE_LOG=" + w.lg,
		"FAKE_STATE=" + w.state,
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		w.t.Fatalf("run at %s: %v\nstdout:\n%s\nstderr:\n%s", label, err, stdout.String(), stderr.String())
	}
	if stdout.Len()+stderr.Len() > 0 {
		w.t.Errorf("run at %s printed (everything goes to logger):\nstdout:\n%s\nstderr:\n%s", label, stdout.String(), stderr.String())
	}
	return readCalls(w.t, w.lg)
}

// runs runs the script at each time and returns what each run did, by time.
func (w *watchdog) runs(ats ...int) map[int][]string {
	w.t.Helper()
	got := map[int][]string{}
	for _, at := range ats {
		if a := actions(w.run(at)); len(a) > 0 {
			got[at] = a
		}
	}
	return got
}

// actions are the calls that change the Pi, and the log lines.
func actions(cs []call) []string {
	var a []string
	for _, c := range cs {
		switch c.tool {
		case "systemctl", "modprobe":
			a = append(a, c.String())
		case "logger":
			if len(c.args) != 3 || c.args[0] != "-t" || c.args[1] != "wifi-watchdog" {
				a = append(a, "bad logger call: "+c.String())
				continue
			}
			a = append(a, "log: "+c.args[2])
		}
	}
	return a
}

func (w *watchdog) outageExists() bool {
	_, err := os.Stat(filepath.Join(w.root, "run/meatgeek-wifi-watchdog"))
	return err == nil
}

func (w *watchdog) writeLastReboot(at int) {
	w.t.Helper()
	p := filepath.Join(w.root, "var/lib/meatgeek-wifi-watchdog.last-reboot")
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		w.t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(strconv.Itoa(t0+at)+"\n"), 0o644); err != nil {
		w.t.Fatal(err)
	}
}

func (w *watchdog) lastReboot() string {
	w.t.Helper()
	b, err := os.ReadFile(filepath.Join(w.root, "var/lib/meatgeek-wifi-watchdog.last-reboot"))
	if errors.Is(err, os.ErrNotExist) {
		return "(none)"
	}
	if err != nil {
		w.t.Fatal(err)
	}
	return strings.TrimSpace(string(b))
}

func assertActions(t *testing.T, got, want map[int][]string) {
	t.Helper()
	if formatActions(got) != formatActions(want) {
		t.Errorf("what each run did:\n got:\n%s\nwant:\n%s", formatActions(got), formatActions(want))
	}
}

func formatActions(m map[int][]string) string {
	var ats []int
	for at := range m {
		ats = append(ats, at)
	}
	sort.Ints(ats)
	var b strings.Builder
	for _, at := range ats {
		b.WriteString("  +" + strconv.Itoa(at) + "s:\n")
		for _, a := range m[at] {
			b.WriteString("    " + a + "\n")
		}
	}
	return b.String()
}

// minutes returns the run times from..to seconds, one a minute, plus extra.
func minutes(from, to int, extra ...int) []int {
	var ats []int
	for at := from; at <= to; at += 60 {
		ats = append(ats, at)
	}
	ats = append(ats, extra...)
	sort.Ints(ats)
	return ats
}

const (
	restartNM    = "systemctl restart NetworkManager"
	removeDriver = "modprobe -r brcmfmac_wcc brcmfmac"
	loadDriver   = "modprobe brcmfmac"
	reboot       = "systemctl reboot"
)

// --- online ------------------------------------------------------------------------

func TestWatchdogOnlineDoesNothing(t *testing.T) {
	t.Parallel()
	forEachShell(t, func(t *testing.T, w *watchdog) {
		cs := w.run(0)
		if a := actions(cs); len(a) > 0 {
			t.Errorf("an online run did something: %v", a)
		}
		pings := find(cs, func(c call) bool { return c.tool == "ping" })
		if len(pings) != 1 || pings[0].args[len(pings[0].args)-1] != gatewayIP {
			t.Errorf("pings: %v, want one of %s", pings, gatewayIP)
		}
		if w.outageExists() {
			t.Error("an online run left an outage")
		}
	})
}

// Online again clears the outage and logs how long it lasted.
func TestWatchdogOnlineClearsTheOutage(t *testing.T) {
	t.Parallel()
	forEachShell(t, func(t *testing.T, w *watchdog) {
		w.online(false)
		got := w.runs(0, 60, 120)
		if !w.outageExists() {
			t.Fatal("offline runs recorded no outage")
		}
		w.online(true)
		for at, a := range w.runs(125, 185) {
			got[at] = a
		}
		assertActions(t, got, map[int][]string{
			0:   {"log: offline: gateway " + gatewayIP + " does not answer"},
			125: {"log: online again: gateway " + gatewayIP + " answers after 2m 5s offline"},
		})
		if w.outageExists() {
			t.Error("the outage is still recorded once online")
		}
	})
}

// --- offline -----------------------------------------------------------------------

// 3, 6 and 15 minutes offline each run their step once, at the minute and
// not a second before; nothing more happens after the reboot.
func TestWatchdogStepsRunOnceEach(t *testing.T) {
	t.Parallel()
	forEachShell(t, func(t *testing.T, w *watchdog) {
		w.online(false)
		got := w.runs(minutes(0, 1500, 179, 359, 899)...)
		assertActions(t, got, map[int][]string{
			0:   {"log: offline: gateway " + gatewayIP + " does not answer"},
			180: {"log: offline for 3m 0s: restarting NetworkManager", restartNM},
			360: {"log: offline for 6m 0s: reloading the Wi-Fi driver (brcmfmac)", removeDriver, loadDriver},
			900: {"log: offline for 15m 0s: rebooting", reboot},
		})
		if got, want := w.lastReboot(), strconv.Itoa(t0+900); got != want {
			t.Errorf("last reboot %s, want %s", got, want)
		}
	})
}

// A run takes at most one step: a clock that jumps past every threshold at
// once still restarts, reloads and reboots on three separate runs.
func TestWatchdogOneStepPerRun(t *testing.T) {
	t.Parallel()
	forEachShell(t, func(t *testing.T, w *watchdog) {
		w.online(false)
		got := w.runs(0, 900, 960, 1020)
		assertActions(t, got, map[int][]string{
			0:    {"log: offline: gateway " + gatewayIP + " does not answer"},
			900:  {"log: offline for 15m 0s: restarting NetworkManager", restartNM},
			960:  {"log: offline for 16m 0s: reloading the Wi-Fi driver (brcmfmac)", removeDriver, loadDriver},
			1020: {"log: offline for 17m 0s: rebooting", reboot},
		})
	})
}

// An outage whose start can't be read starts over, rather than looking
// decades long and taking every step on consecutive runs.
func TestWatchdogUnreadableOutageStartsOver(t *testing.T) {
	t.Parallel()
	forEachShell(t, func(t *testing.T, w *watchdog) {
		w.online(false)
		w.runs(0)
		if err := os.WriteFile(filepath.Join(w.root, "run/meatgeek-wifi-watchdog"), []byte("\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		got := w.runs(minutes(60, 300)...)
		assertActions(t, got, map[int][]string{
			60:  {"log: offline: the outage's start was unreadable; counting from now"},
			240: {"log: offline for 3m 0s: restarting NetworkManager", restartNM},
		})
	})
}

// A date that prints no time: the run does nothing, offline or online.
func TestWatchdogNoTimeDoesNothing(t *testing.T) {
	t.Parallel()
	forEachShell(t, func(t *testing.T, w *watchdog) {
		w.online(false)
		w.runs(0)
		for _, out := range []string{"", "garbage\n"} {
			cs := w.runWithDate(out, strconv.Quote(out))
			if a := actions(cs); strings.Join(a, "|") != "log: date +%s gave no time; doing nothing this run" {
				t.Errorf("date printed %q: %v", out, a)
			}
		}
		// The outage still counts from its real start.
		got := w.runs(180)
		assertActions(t, got, map[int][]string{
			180: {"log: offline for 3m 0s: restarting NetworkManager", restartNM},
		})
	})
}

// No default route is offline too; nothing is pinged.
func TestWatchdogNoDefaultRouteIsOffline(t *testing.T) {
	t.Parallel()
	forEachShell(t, func(t *testing.T, w *watchdog) {
		w.route("")
		w.online(true) // nothing to ping, so this cannot help
		var pings []call
		got := map[int][]string{}
		for _, at := range minutes(0, 180) {
			cs := w.run(at)
			pings = append(pings, find(cs, func(c call) bool { return c.tool == "ping" })...)
			if a := actions(cs); len(a) > 0 {
				got[at] = a
			}
		}
		assertActions(t, got, map[int][]string{
			0:   {"log: offline: no default route"},
			180: {"log: offline for 3m 0s: restarting NetworkManager", restartNM},
		})
		if len(pings) > 0 {
			t.Errorf("pinged without a gateway: %v", pings)
		}
	})
}

// Each outage gets its own steps: a second outage restarts NetworkManager
// again.
func TestWatchdogEachOutageStartsOver(t *testing.T) {
	t.Parallel()
	forEachShell(t, func(t *testing.T, w *watchdog) {
		w.online(false)
		w.runs(0, 180, 240)
		w.online(true)
		w.runs(300)
		w.online(false)
		got := w.runs(minutes(600, 780)...)
		assertActions(t, got, map[int][]string{
			600: {"log: offline: gateway " + gatewayIP + " does not answer"},
			780: {"log: offline for 3m 0s: restarting NetworkManager", restartNM},
		})
	})
}

// A kernel without brcmfmac_wcc: the driver is removed alone.
func TestWatchdogDriverWithoutWcc(t *testing.T) {
	t.Parallel()
	forEachShell(t, func(t *testing.T, w *watchdog) {
		if err := os.WriteFile(filepath.Join(w.state, "no-wcc"), nil, 0o644); err != nil {
			t.Fatal(err)
		}
		w.online(false)
		got := w.runs(0, 180, 360)
		if want := []string{"log: offline for 6m 0s: reloading the Wi-Fi driver (brcmfmac)",
			removeDriver, "modprobe -r brcmfmac", loadDriver}; strings.Join(got[360], "\n") != strings.Join(want, "\n") {
			t.Errorf("at 6 minutes:\n got: %q\nwant: %q", got[360], want)
		}
	})
}

// --- reboot at most once an hour ------------------------------------------------------

// A reboot within the hour of the last is skipped, logged once, and happens
// once the hour has passed if the Pi is still offline.
func TestWatchdogRebootWithinTheHourIsSkipped(t *testing.T) {
	t.Parallel()
	forEachShell(t, func(t *testing.T, w *watchdog) {
		w.writeLastReboot(-1800) // 30 minutes before the outage starts
		w.online(false)
		got := w.runs(minutes(0, 1860, 1799)...)
		assertActions(t, got, map[int][]string{
			0:    {"log: offline: gateway " + gatewayIP + " does not answer"},
			180:  {"log: offline for 3m 0s: restarting NetworkManager", restartNM},
			360:  {"log: offline for 6m 0s: reloading the Wi-Fi driver (brcmfmac)", removeDriver, loadDriver},
			900:  {"log: offline for 15m 0s: not rebooting, the watchdog rebooted 45m 0s ago; waiting until an hour has passed"},
			1800: {"log: offline for 30m 0s: rebooting", reboot},
		})
		if got, want := w.lastReboot(), strconv.Itoa(t0+1800); got != want {
			t.Errorf("last reboot %s, want %s", got, want)
		}
	})
}

// A clock behind the last reboot counts as within the hour, so a Pi whose
// clock is wrong never reboots in a loop.
func TestWatchdogClockBehindTheLastRebootDoesNotReboot(t *testing.T) {
	t.Parallel()
	forEachShell(t, func(t *testing.T, w *watchdog) {
		w.writeLastReboot(86400) // a day ahead of this clock
		w.online(false)
		got := w.runs(minutes(0, 1500)...)
		for at, a := range got {
			for _, c := range a {
				if c == reboot {
					t.Errorf("rebooted at +%ds", at)
				}
			}
		}
		if len(got[900]) != 1 || !strings.Contains(got[900][0], "not rebooting") {
			t.Errorf("at 15 minutes: %q", got[900])
		}
	})
}

// A last-reboot file over an hour old does not hold the reboot back.
func TestWatchdogRebootOverAnHourAfterTheLast(t *testing.T) {
	t.Parallel()
	forEachShell(t, func(t *testing.T, w *watchdog) {
		w.writeLastReboot(900 - 3600)
		w.online(false)
		got := w.runs(0, 180, 360, 900)
		if want := []string{"log: offline for 15m 0s: rebooting", reboot}; strings.Join(got[900], "\n") != strings.Join(want, "\n") {
			t.Errorf("at 15 minutes:\n got: %q\nwant: %q", got[900], want)
		}
	})
}

// --- the units ---------------------------------------------------------------------

func TestWatchdogUnits(t *testing.T) {
	t.Parallel()
	svc := string(mustRead(t, "meatgeek-wifi-watchdog.service"))
	for _, line := range []string{"Type=oneshot", "ExecStart=/usr/local/sbin/meatgeek-wifi-watchdog"} {
		if !strings.Contains(svc, "\n"+line+"\n") {
			t.Errorf("meatgeek-wifi-watchdog.service lacks %s", line)
		}
	}
	if strings.Contains(svc, "\nUser=") {
		t.Error("meatgeek-wifi-watchdog.service must run as root")
	}
	timer := string(mustRead(t, "meatgeek-wifi-watchdog.timer"))
	for _, line := range []string{"OnBootSec=2min", "OnUnitActiveSec=1min", "WantedBy=timers.target"} {
		if !strings.Contains(timer, "\n"+line+"\n") {
			t.Errorf("meatgeek-wifi-watchdog.timer lacks %s", line)
		}
	}
	if s := string(mustRead(t, watchdogScript)); !strings.HasPrefix(s, "#!/bin/sh\n") {
		t.Errorf("%s is not a #!/bin/sh script", watchdogScript)
	}
}
