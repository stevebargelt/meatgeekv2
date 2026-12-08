package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// underAFile is a directory path that cannot be created: its parent is a
// regular file.
func underAFile(t *testing.T) string {
	t.Helper()
	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	return filepath.Join(file, "queue")
}

func homeAt(dir string) func() (string, error) {
	return func() (string, error) { return dir, nil }
}

// The configured directory is used, and created, when it can be.
func TestQueueDir_TheConfiguredDirectory(t *testing.T) {
	logs := captureLogs(t)
	want := filepath.Join(t.TempDir(), "a", "queue")
	got, err := queueDir(want, func() (string, error) {
		t.Error("home was read although the configured directory works")
		return "", errors.New("unused")
	})
	if err != nil || got != want {
		t.Fatalf("queueDir = %q, %v; want %q", got, err, want)
	}
	if fi, err := os.Stat(want); err != nil || !fi.IsDir() {
		t.Errorf("%s was not created: %v", want, err)
	}
	if strings.Contains(logs.String(), "falling back") {
		t.Errorf("a fallback was logged: %s", logs.String())
	}
}

// When the configured directory cannot be created, ~/.meatgeek-pusher/queue
// is, with a warning naming both.
func TestQueueDir_FallsBackToHomeWithAWarning(t *testing.T) {
	logs := captureLogs(t)
	requested := underAFile(t)
	home := t.TempDir()
	want := filepath.Join(home, ".meatgeek-pusher", "queue")

	got, err := queueDir(requested, homeAt(home))
	if err != nil || got != want {
		t.Fatalf("queueDir = %q, %v; want %q", got, err, want)
	}
	if fi, err := os.Stat(want); err != nil || !fi.IsDir() {
		t.Errorf("%s was not created: %v", want, err)
	}
	lines := logLinesWithMsg(t, logs.String(), "queue dir not writable, falling back to user-home location")
	if len(lines) != 1 {
		t.Fatalf("fallback warnings = %d, want 1; logs:\n%s", len(lines), logs.String())
	}
	if lines[0]["level"] != "warning" || lines[0]["requested"] != requested || lines[0]["fallback"] != want {
		t.Errorf("warning = %v, want level warning, requested %q, fallback %q", lines[0], requested, want)
	}
}

// When neither directory can be created, or there is no home to fall back to,
// queueDir fails, naming the directory it could not create.
func TestQueueDir_NeitherCanBeCreated(t *testing.T) {
	requested := underAFile(t)

	homeIsAFile := filepath.Dir(underAFile(t))
	_, err := queueDir(requested, homeAt(homeIsAFile))
	if want := "mkdir fallback queue dir " + filepath.Join(homeIsAFile, ".meatgeek-pusher", "queue"); err == nil || !strings.Contains(err.Error(), want) {
		t.Errorf("unwritable home: err = %v, want it to say %q", err, want)
	}

	_, err = queueDir(requested, func() (string, error) { return "", errors.New("no home") })
	if want := "mkdir queue dir " + requested; err == nil || !strings.Contains(err.Error(), want) {
		t.Errorf("no home: err = %v, want it to say %q", err, want)
	}
}
