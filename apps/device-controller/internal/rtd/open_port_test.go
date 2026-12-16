package rtd_test

// The numbers apps/hat/SOLDERING.md gives for the checks after steps 1 and 2
// (#998), read the way main.go reads a Port: each count converted on the
// HAT's divider and pushed into a 100-sample queue; the log's resAverageQueue
// is the queue's Average and its temp is rtd.Reading of the queue's values.
// goqueue's Average leaves out the oldest sample, so it divides by 99: that is
// the guide's "window's 99 samples", and why no case below flickers sample 0.

import (
	"math"
	"testing"

	queue "github.com/stevebargelt/meatgeekv2/apps/device-controller/goqueue"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/rtd"
)

// portWindow fills a Port's queue as main.go does with 100 counts.
func portWindow(counts []int) *queue.Queue {
	q := queue.New(100)
	for _, c := range counts {
		_ = q.Push(rtd.ProbeLow.Resistance(c))
	}
	return q
}

// openPort is an open Port on the first HAT (2026-12-15): full scale, 1023,
// with flickers of 1022 at the given sample positions.
func openPort(flickers ...int) []int {
	counts := make([]int, 100)
	for i := range counts {
		counts[i] = rtd.FullScale
	}
	for _, i := range flickers {
		counts[i] = rtd.FullScale - 1
	}
	return counts
}

// TestOpenPortFlickerIsMultiplesOf10323: a 1022 count is about 1.02 MΩ on
// the probe-low divider. Averaged over the queue, each one adds about 10,323
// to resAverageQueue, the 41292.9 (4) and 51616.2 (5) of the first HAT's log,
// while temp stays null. The guide's pass is temp null, not resAverageQueue 0.
func TestOpenPortFlickerIsMultiplesOf10323(t *testing.T) {
	if r := rtd.ProbeLow.Resistance(1022); math.Abs(r-1022000) > 1e-6 {
		t.Fatalf("count 1022 = %v Ω, want 1,022,000", r)
	}
	for _, tc := range []struct {
		flickers []int
		avg      float64
	}{
		{nil, 0},
		{[]int{10, 30, 50, 70}, 41292.93},
		{[]int{1, 20, 40, 60, 99}, 51616.16},
	} {
		q := portWindow(openPort(tc.flickers...))
		if got := q.Average(); math.Abs(got-tc.avg) > 0.01 {
			t.Errorf("%d flickers: resAverageQueue = %.2f, want %.2f", len(tc.flickers), got, tc.avg)
		}
		if got := rtd.Reading(rtd.Samples(q.Values()), 0); !math.IsNaN(got) {
			t.Errorf("%d flickers: temp = %v, want null", len(tc.flickers), got)
		}
	}
}

// TestRoomTemperatureProbe: the step 2 pass, a Pt1000 at room temperature
// reads about 1,080 to 1,100 Ω, which is about 69 to 78 °F; the first HAT's
// FOOD 1 read 1085.4 Ω and 71.47 °F.
func TestRoomTemperatureProbe(t *testing.T) {
	if got := rtd.TempF(1085.4); math.Abs(got-71.47) > 0.05 {
		t.Errorf("1085.4 Ω = %.2f °F, want about 71.47", got)
	}
	for _, tc := range []struct{ ohms, lo, hi float64 }{{1080, 68, 70}, {1100, 77, 79}} {
		if got := rtd.TempF(tc.ohms); got < tc.lo || got > tc.hi {
			t.Errorf("%v Ω = %.2f °F, want %v to %v", tc.ohms, got, tc.lo, tc.hi)
		}
	}
}
