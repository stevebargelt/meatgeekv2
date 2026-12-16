package unitstore

import (
	"bytes"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/display"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/logging"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/tempunit"
)

func newLog() (*slog.Logger, *bytes.Buffer) {
	var buf bytes.Buffer
	return logging.NewLogger(&buf, slog.LevelInfo), &buf
}

// Never told a unit: °F, and the displays say it is the default.
func TestLoad_NothingSavedIsDefaultF(t *testing.T) {
	log, _ := newLog()
	s := Load(filepath.Join(t.TempDir(), FileName), log)
	if got := s.Current(); got != (display.UnitState{Unit: tempunit.Fahrenheit, Source: display.UnitDefault}) {
		t.Errorf("Current = %+v; want °F default", got)
	}
}

// No state directory (STATE_DIRECTORY unset): °F default, and Set still
// changes what the displays show.
func TestStore_NoPath(t *testing.T) {
	log, _ := newLog()
	s := Load("", log)
	if s.Current().Source != display.UnitDefault {
		t.Errorf("Current = %+v; want default", s.Current())
	}
	if err := s.Set(tempunit.Celsius); err != nil {
		t.Fatal(err)
	}
	if got := s.Current(); got != (display.UnitState{Unit: tempunit.Celsius, Source: display.UnitTold}) {
		t.Errorf("Current = %+v; want °C told", got)
	}
}

// Told °C, then restarted with no network: the last known unit, saying so.
func TestStore_SetThenRestartIsLastKnown(t *testing.T) {
	path := filepath.Join(t.TempDir(), FileName)
	log, _ := newLog()
	s := Load(path, log)
	if err := s.Set(tempunit.Celsius); err != nil {
		t.Fatal(err)
	}
	if got := s.Current(); got != (display.UnitState{Unit: tempunit.Celsius, Source: display.UnitTold}) {
		t.Errorf("Current after Set = %+v; want °C told", got)
	}
	again := Load(path, log)
	if got := again.Current(); got != (display.UnitState{Unit: tempunit.Celsius, Source: display.UnitLastKnown}) {
		t.Errorf("Current after restart = %+v; want °C last known", got)
	}
	b, err := os.ReadFile(path)
	if err != nil || string(b) != "celsius\n" {
		t.Errorf("file = %q, %v; want the contract's name, celsius", b, err)
	}
}

// A file that is not a unit is the default, logged once as a warning.
func TestLoad_BadFileIsDefaultAndLogged(t *testing.T) {
	path := filepath.Join(t.TempDir(), FileName)
	if err := os.WriteFile(path, []byte("kelvin\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	log, buf := newLog()
	s := Load(path, log)
	if got := s.Current(); got.Unit != tempunit.Fahrenheit || got.Source != display.UnitDefault {
		t.Errorf("Current = %+v; want °F default", got)
	}
	if !strings.Contains(buf.String(), "saved temperature unit unreadable") {
		t.Errorf("no warning for a bad file:\n%s", buf)
	}
}

// A failed save still changes what the displays show this run, and says why.
func TestStore_SaveFailsStillShowsTold(t *testing.T) {
	path := filepath.Join(t.TempDir(), "missing-dir", FileName)
	log, _ := newLog()
	s := Load(path, log)
	if err := s.Set(tempunit.Celsius); err == nil {
		t.Error("Set into a missing directory returned nil; want the write error")
	}
	if got := s.Current(); got != (display.UnitState{Unit: tempunit.Celsius, Source: display.UnitTold}) {
		t.Errorf("Current = %+v; want °C told", got)
	}
}

func TestPath(t *testing.T) {
	if Path("") != "" || Path("/var/lib/meatgeek-controller") != "/var/lib/meatgeek-controller/"+FileName {
		t.Errorf("Path = %q, %q", Path(""), Path("/var/lib/meatgeek-controller"))
	}
}

// A unit told after a restart that differs from the saved one replaces it.
func TestStore_ChangedUnitIsSaved(t *testing.T) {
	path := filepath.Join(t.TempDir(), FileName)
	if err := os.WriteFile(path, []byte("celsius\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	log, _ := newLog()
	if err := Load(path, log).Set(tempunit.Fahrenheit); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(path)
	if err != nil || string(b) != "fahrenheit\n" {
		t.Errorf("file = %q, %v; want fahrenheit", b, err)
	}
	if got := Load(path, log).Current(); got != (display.UnitState{Unit: tempunit.Fahrenheit, Source: display.UnitLastKnown}) {
		t.Errorf("Current after restart = %+v; want °F last known", got)
	}
}

// A rename that fails returns its error and leaves no temporary file behind.
func TestStore_RenameFailsReturnsErrorAndCleansUp(t *testing.T) {
	path := filepath.Join(t.TempDir(), FileName)
	// A non-empty directory where the file goes: writing the .tmp works, the
	// rename onto it does not.
	if err := os.MkdirAll(filepath.Join(path, "x"), 0o700); err != nil {
		t.Fatal(err)
	}
	log, _ := newLog()
	if err := Load(path, log).Set(tempunit.Celsius); err == nil {
		t.Error("Set over a directory returned nil; want the rename error")
	}
	if _, err := os.Stat(path + ".tmp"); !os.IsNotExist(err) {
		t.Errorf("temporary file left behind: stat = %v", err)
	}
}

// A temporary file that cannot be written (here a leftover empty directory in
// its place) fails the save and is removed, so the next save succeeds.
func TestStore_WriteFailsCleansUpForTheNextSave(t *testing.T) {
	path := filepath.Join(t.TempDir(), FileName)
	if err := os.Mkdir(path+".tmp", 0o700); err != nil {
		t.Fatal(err)
	}
	log, _ := newLog()
	s := Load(path, log)
	if err := s.Set(tempunit.Celsius); err == nil {
		t.Fatal("Set with an unwritable temporary file returned nil; want the write error")
	}
	if _, err := os.Stat(path + ".tmp"); !os.IsNotExist(err) {
		t.Errorf("temporary file left behind: stat = %v", err)
	}
	if err := s.Set(tempunit.Celsius); err != nil {
		t.Fatalf("second Set = %v; want it saved", err)
	}
	if b, err := os.ReadFile(path); err != nil || string(b) != "celsius\n" {
		t.Errorf("file = %q, %v; want celsius", b, err)
	}
}

// The data-pusher tells the same unit again every minute (#1009): only a
// change of what the displays show is logged, since the collector ships the
// journal to Azure Monitor.
func TestStore_SetLogsOnlyAChange(t *testing.T) {
	const shown = "the displays show the Device's unit"
	log, buf := newLog()
	s := Load(filepath.Join(t.TempDir(), FileName), log)
	for range 3 {
		if err := s.Set(tempunit.Celsius); err != nil {
			t.Fatal(err)
		}
	}
	if n := strings.Count(buf.String(), shown); n != 1 {
		t.Fatalf("%q logged %d times for °C told three times, want 1:\n%s", shown, n, buf)
	}
	if err := s.Set(tempunit.Fahrenheit); err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(buf.String(), shown); n != 2 {
		t.Fatalf("%q logged %d times after °F, want 2:\n%s", shown, n, buf)
	}
}
