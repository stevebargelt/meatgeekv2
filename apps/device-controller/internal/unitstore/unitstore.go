// Package unitstore keeps the Device's temperature unit for the displays
// across restarts (#1009). The unit is a cloud setting (the Device's
// temperatureUnit); the controller is told it while it runs and saves it, so
// after a restart with no network the displays show the last known unit, and
// say so, instead of assuming °F.
//
// The file holds the contract's name for the unit ("celsius\n"). It lives in
// the unit's state directory: systemd's StateDirectory= sets STATE_DIRECTORY
// (meatgeek-controller.service). With no directory nothing is saved and every
// start shows °F, marked as the default.
package unitstore

import (
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/display"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/logging"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/tempunit"
)

// FileName is the file in the state directory.
const FileName = "temperature-unit"

// Store is the unit the displays show. Safe for concurrent use: Set comes
// from the HTTP surface, Current from the probe loop.
type Store struct {
	path string
	log  *slog.Logger

	mu    sync.Mutex
	state display.UnitState
	saved *tempunit.Unit // what the file holds, when known
}

// Path is the file in dir, or "" when dir is "" (nothing is saved).
func Path(dir string) string {
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, FileName)
}

// Load reads the saved unit: the last known when the file holds one, else
// °F as the default. A file that cannot be read or holds no unit is logged
// and treated as none. It never fails: the displays always have a unit.
func Load(path string, log *slog.Logger) *Store {
	s := &Store{path: path, log: log, state: display.UnitState{Unit: tempunit.Fahrenheit, Source: display.UnitDefault}}
	if path == "" {
		log.Info("no state directory; the displays show °F as the default until told the Device's unit")
		return s
	}
	b, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		log.Info("no saved temperature unit; the displays show °F as the default until told the Device's unit")
		return s
	}
	if err != nil {
		log.Warn("saved temperature unit unreadable; showing °F as the default", "path", path, logging.Err(err))
		return s
	}
	u, ok := tempunit.ParseUnit(strings.TrimSpace(string(b)))
	if !ok {
		log.Warn("saved temperature unit unreadable; showing °F as the default", "path", path, "content", strings.TrimSpace(string(b)))
		return s
	}
	s.state = display.UnitState{Unit: u, Source: display.UnitLastKnown}
	s.saved = &u
	log.Info("showing the last known temperature unit until told the Device's unit", "unit", u.String())
	return s
}

// Current is the unit the displays show now.
func (s *Store) Current() display.UnitState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state
}

// Set is the Device's unit, told now: the displays show it from the next
// update, and it is saved for the next start when it differs from the file.
// A failed save is returned; the displays still show u this run. It logs
// only when what the displays show changes: the data-pusher tells the same
// unit again every minute (unitsync.Refresh), and the Device's collector
// ships this journal to Azure Monitor.
func (s *Store) Set(u tempunit.Unit) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	told := display.UnitState{Unit: u, Source: display.UnitTold}
	if s.state != told {
		s.log.Info("set_temperature_unit: the displays show the Device's unit", "temperatureUnit", u.String())
	}
	s.state = told
	if s.path == "" || (s.saved != nil && *s.saved == u) {
		return nil
	}
	if err := writeFile(s.path, u.String()+"\n"); err != nil {
		return err
	}
	s.saved = &u
	return nil
}

// writeFile replaces path through a synced temporary file and a rename, so a
// power cut leaves the old unit or the new one, never half a file. A failed
// write leaves no temporary file behind.
func writeFile(path, content string) error {
	tmp := path + ".tmp"
	if err := writeSynced(tmp, content); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// writeSynced writes content to path and syncs it to disk before closing.
func writeSynced(path, content string) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, werr := f.WriteString(content)
	// Sync, then Close, run whatever the write did; the save fails with every
	// error among the three, joined.
	return errors.Join(werr, f.Sync(), f.Close())
}
