package queue

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sirupsen/logrus"
)

// The tests in this file pin the queue's flush, rollover, eviction, compaction
// and reopen paths at their exact boundaries (#515). Every record here carries
// a 4-byte payload, so each one is recSize bytes on disk. FlushInterval is an
// hour, so the background flush never fires during a test: what reaches the
// file is decided by FlushEveryN and Close alone.

const recSize = recordHeaderSize + 4

func rec(i int) []byte { return []byte{'r', 'e', 'c', byte('0' + i)} }

func openQueue(t *testing.T, dir string, o Options) *Queue {
	t.Helper()
	if o.Logger == nil {
		o.Logger = quietLogger()
	}
	if o.FlushInterval == 0 {
		o.FlushInterval = time.Hour
	}
	q, err := Open(dir, o)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	return q
}

func enqueue(t *testing.T, q *Queue, recs ...int) {
	t.Helper()
	for _, i := range recs {
		if err := q.Enqueue(rec(i)); err != nil {
			t.Fatalf("Enqueue(rec%d): %v", i, err)
		}
	}
}

func closeQueue(t *testing.T, q *Queue) {
	t.Helper()
	if err := q.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
}

// segmentFiles lists the segment files on disk, oldest first.
func segmentFiles(t *testing.T, dir string) []string {
	t.Helper()
	segs, err := listSegments(dir)
	if err != nil {
		t.Fatalf("listSegments: %v", err)
	}
	out := make([]string, 0, len(segs))
	for _, s := range segs {
		out = append(out, s.path)
	}
	return out
}

// bytesOnDisk is the total size of the segment files as the OS sees them,
// i.e. what has left the queue's write buffer.
func bytesOnDisk(t *testing.T, dir string) int64 {
	t.Helper()
	var total int64
	for _, p := range segmentFiles(t, dir) {
		info, err := os.Stat(p)
		if err != nil {
			t.Fatalf("stat %s: %v", p, err)
		}
		total += info.Size()
	}
	return total
}

func assertDrains(t *testing.T, q *Queue, want ...int) {
	t.Helper()
	got := drainAll(t, q)
	var gotS, wantS []string
	for _, p := range got {
		gotS = append(gotS, string(p))
	}
	for _, i := range want {
		wantS = append(wantS, string(rec(i)))
	}
	if strings.Join(gotS, ",") != strings.Join(wantS, ",") {
		t.Fatalf("drained %v, want %v", gotS, wantS)
	}
}

// blockRemoval replaces a file with a non-empty directory of the same name, so
// os.Remove on that path fails with an error other than "not exist".
func blockRemoval(t *testing.T, path string) {
	t.Helper()
	if err := os.Remove(path); err != nil {
		t.Fatalf("remove %s: %v", path, err)
	}
	if err := os.MkdirAll(filepath.Join(path, "blocker"), 0o755); err != nil {
		t.Fatalf("mkdir blocker: %v", err)
	}
}

func readMeta(t *testing.T, dir string) metaState {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(dir, metaFile))
	if err != nil {
		t.Fatalf("read meta: %v", err)
	}
	var m metaState
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatalf("parse meta: %v", err)
	}
	return m
}

func writeMeta(t *testing.T, dir string, m metaState) {
	t.Helper()
	data, err := json.Marshal(&m)
	if err != nil {
		t.Fatalf("marshal meta: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, metaFile), data, 0o644); err != nil {
		t.Fatalf("write meta: %v", err)
	}
}

func recordingLogger() (*logrus.Logger, *recordingHook) {
	hook := &recordingHook{}
	l := logrus.New()
	l.SetOutput(&bytes.Buffer{})
	l.AddHook(hook)
	return l, hook
}

func TestQueueSyncsEveryFlushEveryNEnqueues(t *testing.T) {
	dir := t.TempDir()
	q := openQueue(t, dir, Options{FlushEveryN: 2})
	defer q.Close()

	steps := []struct {
		rec      int
		wantDisk int64
	}{
		{1, 0},           // one pending write: still buffered
		{2, 2 * recSize}, // the second reaches FlushEveryN: synced
		{3, 2 * recSize}, // the count restarts after a sync
		{4, 4 * recSize},
	}
	for _, s := range steps {
		enqueue(t, q, s.rec)
		if got := bytesOnDisk(t, dir); got != s.wantDisk {
			t.Fatalf("after rec%d: %d bytes on disk, want %d", s.rec, got, s.wantDisk)
		}
	}
}

func TestQueueDefaultFlushEveryNKeepsOneWriteBuffered(t *testing.T) {
	dir := t.TempDir()
	q := openQueue(t, dir, Options{})
	defer q.Close()

	enqueue(t, q, 1)
	if got := bytesOnDisk(t, dir); got != 0 {
		t.Fatalf("%d bytes on disk after one enqueue, want 0 (default FlushEveryN is %d)", got, defaultFlushEveryN)
	}
}

func TestQueueDefaultMaxSegmentBytesKeepsRecordsInOneSegment(t *testing.T) {
	dir := t.TempDir()
	q := openQueue(t, dir, Options{})
	defer q.Close()

	enqueue(t, q, 1, 2, 3)
	if got := segmentFiles(t, dir); len(got) != 1 {
		t.Fatalf("%d segment files, want 1: %v", len(got), got)
	}
}

func TestQueueDefaultMaxBytesKeepsSmallSegments(t *testing.T) {
	dir := t.TempDir()
	q := openQueue(t, dir, Options{MaxSegmentBytes: recSize})
	defer q.Close()

	enqueue(t, q, 1, 2, 3)
	assertDrains(t, q, 1, 2, 3)
}

func TestQueueRollsOverWhenSegmentReachesMaxSegmentBytes(t *testing.T) {
	dir := t.TempDir()
	q := openQueue(t, dir, Options{MaxSegmentBytes: recSize})
	defer q.Close()

	enqueue(t, q, 1)
	if got := segmentFiles(t, dir); len(got) != 1 {
		t.Fatalf("after rec1: %d segment files, want 1", len(got))
	}
	enqueue(t, q, 2) // the first segment is exactly MaxSegmentBytes: roll over
	if got := segmentFiles(t, dir); len(got) != 2 {
		t.Fatalf("after rec2: %d segment files, want 2", len(got))
	}
	assertDrains(t, q, 1, 2)
}

func TestQueueAppendsWhileSegmentIsBelowMaxSegmentBytes(t *testing.T) {
	dir := t.TempDir()
	q := openQueue(t, dir, Options{MaxSegmentBytes: recSize + 1})
	defer q.Close()

	enqueue(t, q, 1, 2) // rec1 leaves the segment one byte under the cap
	if got := segmentFiles(t, dir); len(got) != 1 {
		t.Fatalf("after rec2: %d segment files, want 1", len(got))
	}
	enqueue(t, q, 3)
	if got := segmentFiles(t, dir); len(got) != 2 {
		t.Fatalf("after rec3: %d segment files, want 2", len(got))
	}
}

func TestQueueReopenAppendsToSegmentUntilItIsFull(t *testing.T) {
	dir := t.TempDir()
	opts := Options{MaxSegmentBytes: 2 * recSize}

	q := openQueue(t, dir, opts)
	enqueue(t, q, 1)
	closeQueue(t, q)

	q = openQueue(t, dir, opts) // the segment has room: append to it
	enqueue(t, q, 2)
	if got := segmentFiles(t, dir); len(got) != 1 {
		t.Fatalf("after reopen with room: %d segment files, want 1", len(got))
	}
	closeQueue(t, q)

	q = openQueue(t, dir, opts) // the segment is exactly full: start a new one
	defer q.Close()
	enqueue(t, q, 3)
	if got := segmentFiles(t, dir); len(got) != 2 {
		t.Fatalf("after reopen when full: %d segment files, want 2", len(got))
	}
	assertDrains(t, q, 1, 2, 3)
}

// A crash after a record is synced but before meta.json is rewritten leaves the
// stored next id one behind the last record on disk. Reopening must not hand
// that id out again.
func TestQueueReopenWithStoredNextIDOneBehindDoesNotReuseIt(t *testing.T) {
	dir := t.TempDir()
	q := openQueue(t, dir, Options{})
	enqueue(t, q, 1, 2)
	closeQueue(t, q)

	m := readMeta(t, dir)
	if m.NextID != 3 {
		t.Fatalf("stored nextId = %d, want 3", m.NextID)
	}
	m.NextID = 2 // record 2 is on disk, meta has not caught up
	writeMeta(t, dir, m)

	q = openQueue(t, dir, Options{})
	defer q.Close()
	enqueue(t, q, 3)

	var ids []uint64
	for {
		id, _, ok := q.Peek()
		if !ok {
			break
		}
		ids = append(ids, id)
		if err := q.Ack(id); err != nil {
			t.Fatalf("Ack(%d): %v", id, err)
		}
	}
	if len(ids) != 3 || ids[0] != 1 || ids[1] != 2 || ids[2] != 3 {
		t.Fatalf("delivered ids %v, want [1 2 3]", ids)
	}
}

func TestQueueReopenTruncatesTornTail(t *testing.T) {
	dir := t.TempDir()
	q := openQueue(t, dir, Options{})
	enqueue(t, q, 1)
	closeQueue(t, q)

	segs := segmentFiles(t, dir)
	f, err := os.OpenFile(segs[0], os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		t.Fatalf("open segment: %v", err)
	}
	if _, err := f.Write([]byte{0, 0, 0, 0, 0}); err != nil { // a torn header
		t.Fatalf("write torn header: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatalf("close segment: %v", err)
	}

	q = openQueue(t, dir, Options{})
	defer q.Close()
	enqueue(t, q, 2)
	assertDrains(t, q, 1, 2)
}

func TestQueueEnqueueReturnsEvictionError(t *testing.T) {
	dir := t.TempDir()
	q := openQueue(t, dir, Options{MaxSegmentBytes: recSize, MaxBytes: 2 * recSize})
	defer q.Close()

	enqueue(t, q, 1, 2)
	blockRemoval(t, segmentFiles(t, dir)[0])

	err := q.Enqueue(rec(3)) // three records exceed MaxBytes: evict the first segment
	if err == nil || !strings.Contains(err.Error(), "evict segment") {
		t.Fatalf("Enqueue error = %v, want the eviction error", err)
	}
}

func TestQueueAckReturnsCompactionError(t *testing.T) {
	dir := t.TempDir()
	q := openQueue(t, dir, Options{MaxSegmentBytes: recSize})
	defer q.Close()

	enqueue(t, q, 1, 2)
	id, _, ok := q.Peek()
	if !ok {
		t.Fatal("Peek: not ok")
	}
	blockRemoval(t, segmentFiles(t, dir)[0])

	err := q.Ack(id) // the first segment is now fully acked: compact it
	if err == nil || !strings.Contains(err.Error(), "remove segment") {
		t.Fatalf("Ack error = %v, want the compaction error", err)
	}
}

func TestQueueAckRemovesSegmentOnceItsLastRecordIsAcked(t *testing.T) {
	dir := t.TempDir()
	q := openQueue(t, dir, Options{MaxSegmentBytes: recSize})
	defer q.Close()

	enqueue(t, q, 1, 2)
	id, _, ok := q.Peek()
	if !ok {
		t.Fatal("Peek: not ok")
	}
	if err := q.Ack(id); err != nil {
		t.Fatalf("Ack: %v", err)
	}
	if got := segmentFiles(t, dir); len(got) != 1 {
		t.Fatalf("%d segment files after acking all of the first, want 1: %v", len(got), got)
	}
}

func TestQueueEvictsOnlyWhileOverMaxBytes(t *testing.T) {
	dir := t.TempDir()
	q := openQueue(t, dir, Options{MaxSegmentBytes: recSize, MaxBytes: 2 * recSize})
	defer q.Close()

	enqueue(t, q, 1, 2, 3) // dropping rec1 brings the total to exactly MaxBytes
	assertDrains(t, q, 2, 3)
}

func TestQueueKeepsWriteSegmentLargerThanMaxBytes(t *testing.T) {
	dir := t.TempDir()
	q := openQueue(t, dir, Options{MaxBytes: 1})
	defer q.Close()

	enqueue(t, q, 1, 2)
	assertDrains(t, q, 1, 2)
}

func TestQueueEvictionWarnsWithUnackedRecordsDropped(t *testing.T) {
	dir := t.TempDir()
	logger, hook := recordingLogger()
	q := openQueue(t, dir, Options{MaxSegmentBytes: 2 * recSize, MaxBytes: 2*recSize + recSize/2, Logger: logger})
	defer q.Close()

	enqueue(t, q, 1, 2) // the first segment holds rec1 and rec2
	id, _, ok := q.Peek()
	if !ok {
		t.Fatal("Peek: not ok")
	}
	if err := q.Ack(id); err != nil {
		t.Fatalf("Ack: %v", err)
	}
	enqueue(t, q, 3) // a new segment; the total is over MaxBytes, so the first goes

	warnings := hook.Warnings()
	if len(warnings) != 1 {
		t.Fatalf("%d warnings, want 1: %+v", len(warnings), warnings)
	}
	if got := warnings[0].Data["dropped"]; got != uint64(1) {
		t.Fatalf("dropped = %v, want 1 (rec1 was acked; only rec2 is lost)", got)
	}
	assertDrains(t, q, 3)
}

// An Ack whose compaction failed has moved the head past a segment that is
// still on disk. Evicting that segment later loses no unacked record, so it
// must not warn.
func TestQueueEvictingAnAckedSegmentDoesNotWarn(t *testing.T) {
	dir := t.TempDir()
	q := openQueue(t, dir, Options{MaxSegmentBytes: recSize})
	enqueue(t, q, 1, 2)
	closeQueue(t, q)

	m := readMeta(t, dir)
	m.HeadID = 2 // rec1 acked; its segment was not removed
	writeMeta(t, dir, m)

	logger, hook := recordingLogger()
	q = openQueue(t, dir, Options{MaxSegmentBytes: recSize, MaxBytes: 2 * recSize, Logger: logger})
	defer q.Close()
	enqueue(t, q, 3) // evicts rec1's segment

	if w := hook.Warnings(); len(w) != 0 {
		t.Fatalf("%d warnings, want none: %+v", len(w), w)
	}
	assertDrains(t, q, 2, 3)
}

func TestQueueNextSeqLogsNoErrorWhenMetaIsWritten(t *testing.T) {
	dir := t.TempDir()
	logger, hook := recordingLogger()
	q := openQueue(t, dir, Options{Logger: logger})
	defer q.Close()

	if seq := q.NextSeq(); seq != 1 {
		t.Fatalf("NextSeq = %d, want 1", seq)
	}
	hook.mu.Lock()
	defer hook.mu.Unlock()
	if len(hook.entries) != 0 {
		t.Fatalf("logged %d entries, want none: %+v", len(hook.entries), hook.entries)
	}
}

func TestQueueCloseReturnsMetaWriteError(t *testing.T) {
	dir := t.TempDir()
	q := openQueue(t, dir, Options{})
	enqueue(t, q, 1)
	// meta.json is written through a temp file; a directory in its place fails the write.
	if err := os.MkdirAll(filepath.Join(dir, metaTempFile, "blocker"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}

	if err := q.Close(); err == nil {
		t.Fatal("Close returned nil, want the meta write error")
	}
}

// Closing the segment file under the queue makes the next buffer flush fail.
// Peek must report that failure, not read past the bytes left in the buffer.
func TestQueuePeekLogsBufferFlushError(t *testing.T) {
	dir := t.TempDir()
	logger, hook := recordingLogger()
	q := openQueue(t, dir, Options{Logger: logger})
	defer q.Close()

	enqueue(t, q, 1) // buffered: default FlushEveryN is above 1
	if err := q.writeFile.Close(); err != nil {
		t.Fatalf("close segment file: %v", err)
	}

	if _, _, ok := q.Peek(); ok {
		t.Fatal("Peek ok, want not ok after a failed buffer flush")
	}
	hook.mu.Lock()
	defer hook.mu.Unlock()
	if len(hook.entries) != 1 || hook.entries[0].Message != "queue: peek buffer flush failed" {
		t.Fatalf("logged %+v, want one peek buffer flush error", hook.entries)
	}
}

// When the fsync and the file close both fail, Close returns the first error.
func TestQueueCloseReturnsFirstError(t *testing.T) {
	dir := t.TempDir()
	q := openQueue(t, dir, Options{})
	if err := q.writeFile.Close(); err != nil { // fails the fsync, then the close
		t.Fatalf("close segment file: %v", err)
	}

	err := q.Close()
	var pe *os.PathError
	if !errors.As(err, &pe) || pe.Op != "sync" {
		t.Fatalf("Close error = %v, want the sync error", err)
	}
}

func TestQueueCloseClosesTheSegmentFile(t *testing.T) {
	dir := t.TempDir()
	q := openQueue(t, dir, Options{})
	f := q.writeFile
	closeQueue(t, q)

	if _, err := f.Write(rec(1)); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("write after Close: %v, want %v", err, os.ErrClosed)
	}
}
