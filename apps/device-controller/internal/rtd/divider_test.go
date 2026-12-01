package rtd

import (
	"math"
	"strings"
	"testing"
)

// oldGetResistance is the conversion main.go used before the divider setting
// (probe on the 3.3V side), kept verbatim as the regression reference.
func oldGetResistance(adcValue int) float64 {
	var rtdV float64 = (float64(adcValue) / 1023) * 3.3
	R := ((3.3 * 1000) - (rtdV * 1000)) / rtdV
	return R
}

// countFor is the MCP3008 count a Pt1000 at tempF gives on divider d, rounded
// to the nearest step as the ADC would.
func countFor(d Divider, tempF float64) int {
	r := ResistanceAt(tempF)
	switch d {
	case ProbeLow:
		return int(math.Round(1023 * r / (1000 + r)))
	default:
		return int(math.Round(1023 * 1000 / (1000 + r)))
	}
}

// readCounts is one window of n identical counts on divider d, read as the
// controller reads it: each count converted to a resistance, then evaluated
// with the divider's correction for port.
func readCounts(d Divider, port, count, n int) float64 {
	s := make([]float64, n)
	for i := range s {
		s[i] = d.Resistance(count)
	}
	return Reading(s, d.Correction(port))
}

func TestResistanceFormulas(t *testing.T) {
	for c := 1; c < 1023; c++ {
		low := 1000 * float64(c) / float64(1023-c)
		if got := ProbeLow.Resistance(c); math.Abs(got-low) > 1e-9*low {
			t.Fatalf("ProbeLow.Resistance(%d) = %v, want %v", c, got, low)
		}
		high := 1000 * float64(1023-c) / float64(c)
		if got := ProbeHigh.Resistance(c); math.Abs(got-high) > 1e-9*high {
			t.Fatalf("ProbeHigh.Resistance(%d) = %v, want %v", c, got, high)
		}
	}
}

// TestProbeHighIsTodaysConversion: the hand-wired Device reads exactly as it
// did before the setting existed, for every count between the rails. At 1023
// today's conversion gives about 5e-14 Ω and the new one 0: both are below
// MinResistance, so that window was and is no reading (TestEndCountsGiveNoReading).
func TestProbeHighIsTodaysConversion(t *testing.T) {
	if old := oldGetResistance(1023); old >= MinResistance {
		t.Fatalf("today's conversion at 1023 = %v, expected no reading", old)
	}
	for c := 1; c < 1023; c++ {
		if got, want := ProbeHigh.Resistance(c), oldGetResistance(c); got != want {
			t.Fatalf("ProbeHigh.Resistance(%d) = %v, today's conversion gives %v", c, got, want)
		}
	}
}

func TestEndCountsGiveNoReading(t *testing.T) {
	for _, d := range []Divider{ProbeLow, ProbeHigh} {
		for _, c := range []int{0, 1023, -1, 1024} {
			for port := 0; port < Ports; port++ {
				if got := readCounts(d, port, c, 100); !math.IsNaN(got) {
					t.Errorf("%s count %d port %d = %v, want no reading", d, c, port, got)
				}
			}
		}
	}
}

// TestUnpluggedOnTheBoard: on the HAT an unplugged jack leaves the node pulled
// to the analog 3.3V through the 1kΩ, so the ADC reads full scale (1023) with
// a little noise below it. Neither gives a reading.
func TestUnpluggedOnTheBoard(t *testing.T) {
	if got := readCounts(ProbeLow, 1, 1023, 100); !math.IsNaN(got) {
		t.Errorf("full scale = %v, want no reading", got)
	}
	s := make([]float64, 100)
	for i := range s {
		s[i] = ProbeLow.Resistance(1023 - i%3) // 1023, 1022, 1021, ...
	}
	if got := Reading(s, ProbeLow.Correction(1)); !math.IsNaN(got) {
		t.Errorf("noisy full scale = %v, want no reading", got)
	}
}

func TestKnownTemperaturesOnEachSide(t *testing.T) {
	for _, d := range []Divider{ProbeLow, ProbeHigh} {
		for _, f := range []float64{32, 70, 225, 275, 500} {
			c := countFor(d, f)
			// No correction: one ADC step is a few °F around these temperatures.
			s := []float64{d.Resistance(c)}
			got := Reading(s, 0)
			if math.IsNaN(got) || math.Abs(got-f) > 3 {
				t.Errorf("%s: count %d for %v °F reads %v", d, c, f, got)
			}
		}
	}
}

func TestCorrectionsApplyOnlyWithProbeHigh(t *testing.T) {
	want := []float64{-6, -8, 2, -1, -5}
	for port, w := range want {
		if got := ProbeHigh.Correction(port); got != w {
			t.Errorf("ProbeHigh.Correction(%d) = %v, want %v", port, got, w)
		}
		if got := ProbeLow.Correction(port); got != 0 {
			t.Errorf("ProbeLow.Correction(%d) = %v, want 0", port, got)
		}
	}
	// The same count at 225 °F reads 8 °F lower on Food Port 1 with probe-high.
	c := countFor(ProbeHigh, 225)
	plain := Reading([]float64{ProbeHigh.Resistance(c)}, 0)
	if got := readCounts(ProbeHigh, 1, c, 100); math.Abs(got-(plain-8)) > 1e-9 {
		t.Errorf("probe-high Food 1 = %v, want %v", got, plain-8)
	}
	c = countFor(ProbeLow, 225)
	plain = Reading([]float64{ProbeLow.Resistance(c)}, 0)
	if got := readCounts(ProbeLow, 1, c, 100); math.Abs(got-plain) > 1e-9 {
		t.Errorf("probe-low Food 1 = %v, want uncorrected %v", got, plain)
	}
}

func TestParseDivider(t *testing.T) {
	for _, tc := range []struct {
		in   string
		want Divider
	}{
		{"probe-low", ProbeLow},
		{"probe-high", ProbeHigh},
	} {
		got, err := ParseDivider(tc.in)
		if err != nil || got != tc.want {
			t.Errorf("ParseDivider(%q) = %v, %v; want %v", tc.in, got, err, tc.want)
		}
		if got.String() != tc.in {
			t.Errorf("%v.String() = %q, want %q", got, got.String(), tc.in)
		}
	}
	for _, in := range []string{"", "low", "PROBE-HIGH", "probe_low"} {
		_, err := ParseDivider(in)
		if err == nil {
			t.Errorf("ParseDivider(%q): want an error", in)
			continue
		}
		if !strings.Contains(err.Error(), "probe-low") || !strings.Contains(err.Error(), "probe-high") {
			t.Errorf("ParseDivider(%q) error %q does not name the valid values", in, err)
		}
	}
}

func TestDefaultDividerIsTheBoard(t *testing.T) {
	var d Divider
	if d != ProbeLow || DefaultDivider != ProbeLow {
		t.Errorf("zero Divider = %v, DefaultDivider = %v; want probe-low", d, DefaultDivider)
	}
}
