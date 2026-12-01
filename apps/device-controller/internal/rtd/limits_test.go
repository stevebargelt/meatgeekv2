package rtd

import "testing"

// The limits are inclusive, and a rail or an unknown port gives the zero its
// doc comment promises (#515). TempF(R0) is exactly 32 °F, so a correction
// puts the corrected temperature exactly on a limit.

func TestRailsGiveZeroResistanceOnBothDividers(t *testing.T) {
	for _, d := range []Divider{ProbeLow, ProbeHigh} {
		for _, c := range []int{0, FullScale} {
			if got := d.Resistance(c); got != 0 {
				t.Errorf("%s.Resistance(%d) = %v, want 0", d, c, got)
			}
		}
	}
}

func TestCorrectionOfAPortPastTheLastIsZero(t *testing.T) {
	if got := ProbeHigh.Correction(Ports); got != 0 {
		t.Errorf("ProbeHigh.Correction(%d) = %v, want 0", Ports, got)
	}
}

func TestEvaluateAcceptsSamplesOnTheResistanceLimits(t *testing.T) {
	// The corrections keep the temperature inside its limits, so only the
	// resistance check decides.
	for _, c := range []struct {
		sample, correction float64
	}{
		{MinResistance, 1},
		{MaxResistance, -1},
	} {
		if _, ok := Evaluate([]float64{c.sample}, c.correction); !ok {
			t.Errorf("Evaluate(%v, %v) gave no reading, want one", c.sample, c.correction)
		}
	}
}

func TestEvaluateAcceptsTemperaturesOnTheLimits(t *testing.T) {
	for _, want := range []float64{MinTempF, MaxTempF} {
		got, ok := Evaluate([]float64{R0}, want-32)
		if !ok || got != want {
			t.Errorf("Evaluate(R0, %v) = %v, %v, want %v, true", want-32, got, ok, want)
		}
	}
}
