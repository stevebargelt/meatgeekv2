package atomicfile

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// writer is the shape Write and WriteNew share.
type writer func(path string, data []byte, perm os.FileMode) error

var writers = []struct {
	name  string
	write writer
}{
	{"Write", Write},
	{"WriteNew", WriteNew},
}

// assertOnly fails unless dir holds exactly the named entries: no temp file
// is left beside them.
func assertOnly(t *testing.T, dir string, names ...string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read dir: %v", err)
	}
	got := make([]string, 0, len(entries))
	for _, e := range entries {
		got = append(got, e.Name())
	}
	if len(got) != len(names) {
		t.Fatalf("dir holds %q, want exactly %q", got, names)
	}
	for i := range names {
		if got[i] != names[i] {
			t.Fatalf("dir holds %q, want exactly %q", got, names)
		}
	}
}

func assertFile(t *testing.T, path, want string, perm os.FileMode) {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	if string(got) != want {
		t.Fatalf("%s holds %q, want %q", path, got, want)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat %s: %v", path, err)
	}
	if info.Mode().Perm() != perm {
		t.Fatalf("%s has mode %v, want %v", path, info.Mode().Perm(), perm)
	}
}

// readOnlyDir makes dir unwritable for the test and restores it after, so
// t.TempDir can clean up.
func readOnlyDir(t *testing.T, dir string) {
	t.Helper()
	if err := os.Chmod(dir, 0o555); err != nil {
		t.Fatalf("chmod dir: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o755) })
	// root ignores directory permissions; the test would prove nothing.
	probe, err := os.CreateTemp(dir, "probe-*")
	if err == nil {
		_ = probe.Close()
		_ = os.Remove(probe.Name())
		t.Skip("directory permissions are not enforced for this user (root?)")
	}
}

func TestCreatesFileWithContentAndNoTempLeft(t *testing.T) {
	for _, w := range writers {
		t.Run(w.name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "device.key")

			if err := w.write(path, []byte("secret"), 0o600); err != nil {
				t.Fatalf("%s: %v", w.name, err)
			}

			assertFile(t, path, "secret", 0o600)
			assertOnly(t, dir, "device.key")
		})
	}
}

// The process umask (0022 on most systems) would narrow 0o666 to 0o644 if the
// mode came from the create; the target gets exactly the requested mode.
func TestModeIsExactlyPermNotNarrowedByUmask(t *testing.T) {
	old := syscall.Umask(0o077)
	t.Cleanup(func() { syscall.Umask(old) })
	for _, w := range writers {
		t.Run(w.name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "assignment.json")

			if err := w.write(path, []byte("{}"), 0o666); err != nil {
				t.Fatalf("%s: %v", w.name, err)
			}

			assertFile(t, path, "{}", 0o666)
		})
	}
}

func TestWriteReplacesTheWholeFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "claim.json")
	if err := os.WriteFile(path, []byte("the old, longer content"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := Write(path, []byte("new"), 0o644); err != nil {
		t.Fatalf("Write: %v", err)
	}

	// No tail of the longer old content is left, and the mode is the new one.
	assertFile(t, path, "new", 0o644)
	assertOnly(t, dir, "claim.json")
}

// A reader that opened the file before the replace keeps reading the old
// bytes; one that opens it after reads the new: never a mix.
func TestWriteSwapsTheFileRatherThanWritingInPlace(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "claim.json")
	if err := os.WriteFile(path, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	before, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer before.Close()

	if err := Write(path, []byte("new"), 0o600); err != nil {
		t.Fatalf("Write: %v", err)
	}

	buf := make([]byte, 16)
	n, _ := before.Read(buf)
	if string(buf[:n]) != "old" {
		t.Fatalf("reader opened before the write read %q, want %q", buf[:n], "old")
	}
	assertFile(t, path, "new", 0o600)
}

func TestWriteNewRefusesAnExistingFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "device.crt")
	if err := os.WriteFile(path, []byte("enrolled cert"), 0o640); err != nil {
		t.Fatal(err)
	}

	err := WriteNew(path, []byte("other cert"), 0o600)

	if !errors.Is(err, os.ErrExist) {
		t.Fatalf("WriteNew over an existing file: err = %v, want one matching os.ErrExist", err)
	}
	if want := "atomicfile: " + path + ": file already exists"; err.Error() != want {
		t.Fatalf("err = %q, want %q", err, want)
	}
	assertFile(t, path, "enrolled cert", 0o640)
	assertOnly(t, dir, "device.crt")
}

func TestUnwritableDirectoryFailsAndLeavesTargetUnchanged(t *testing.T) {
	for _, w := range writers {
		t.Run(w.name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "claim.json")
			if err := os.WriteFile(path, []byte("old"), 0o600); err != nil {
				t.Fatal(err)
			}
			readOnlyDir(t, dir)

			err := w.write(path, []byte("new"), 0o600)

			if !errors.Is(err, os.ErrPermission) {
				t.Fatalf("%s into a read-only dir: err = %v, want one matching os.ErrPermission", w.name, err)
			}
			assertFile(t, path, "old", 0o600)
			assertOnly(t, dir, "claim.json")
		})
	}
}

func TestMissingDirectoryFails(t *testing.T) {
	for _, w := range writers {
		t.Run(w.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "missing", "claim.json")

			err := w.write(path, []byte("new"), 0o600)

			if !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("%s into a missing dir: err = %v, want one matching os.ErrNotExist", w.name, err)
			}
		})
	}
}

// The temp file is written, but taking the target's name fails: the temp
// file is removed and the target stays as it was.
func TestFailedRenameRemovesTheTempFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "claim.json")
	if err := os.Mkdir(path, 0o755); err != nil {
		t.Fatal(err)
	}

	err := Write(path, []byte("new"), 0o600)

	if err == nil {
		t.Fatal("Write over a directory: err = nil, want an error")
	}
	info, statErr := os.Stat(path)
	if statErr != nil || !info.IsDir() {
		t.Fatalf("target changed: %v, %v", info, statErr)
	}
	assertOnly(t, dir, "claim.json")
}
