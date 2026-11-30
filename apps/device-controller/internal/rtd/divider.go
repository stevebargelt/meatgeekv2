package rtd

import "fmt"

// Divider is the side of the MCP3008 voltage divider the Probe sits on. The
// divider is the analog 3.3V, a 1kΩ fixed resistor and the Probe in series;
// the ADC reads the node between them, ratiometric to the same 3.3V.
type Divider int

const (
	// ProbeLow is the HAT (ADR 0002): 3.3V → 1kΩ → node → Probe → ground.
	// It is the zero value and the default.
	ProbeLow Divider = iota
	// ProbeHigh is the hand-wired Device: 3.3V → Probe → node → 1kΩ → ground.
	ProbeHigh
)

// DefaultDivider is the divider the controller uses without --divider.
const DefaultDivider = ProbeLow

// Ports is the number of Ports: the Smoker Port (ADC channel 0) and Food
// Ports 1–4 (channels 1–4).
const Ports = 5

// FullScale is the MCP3008's largest count.
const FullScale = 1023

// FixedResistance is the divider's fixed resistor, in ohms.
const FixedResistance = 1000.0

// probeHighCorrections are the per-Port offsets, in °F, tuned by hand for the
// loose-tolerance circuits of the one hand-wired Device. They belong to those
// circuits, so they apply only with ProbeHigh.
var probeHighCorrections = [Ports]float64{-6.0, -8.0, 2.0, -1.0, -5.0}

// ParseDivider reads the --divider value: "probe-low" or "probe-high".
func ParseDivider(s string) (Divider, error) {
	switch s {
	case "probe-low":
		return ProbeLow, nil
	case "probe-high":
		return ProbeHigh, nil
	}
	return DefaultDivider, fmt.Errorf("unknown divider %q: want probe-low (the HAT) or probe-high (the hand-wired Device)", s)
}

func (d Divider) String() string {
	switch d {
	case ProbeLow:
		return "probe-low"
	case ProbeHigh:
		return "probe-high"
	}
	return fmt.Sprintf("Divider(%d)", int(d))
}

// Resistance converts a raw MCP3008 count c (0–1023) to the Probe's
// resistance in ohms:
//
//	ProbeLow:  R = 1000·c / (1023 − c)
//	ProbeHigh: R = 1000·(1023 − c) / c
//
// A count of 0 or 1023 (or outside 0–1023) is a rail, not a Probe: it gives
// 0, a sample that makes its whole window no reading (see Evaluate). That
// keeps unplugged detection the same on both sides.
func (d Divider) Resistance(c int) float64 {
	if c <= 0 || c >= FullScale {
		return 0
	}
	if d == ProbeHigh {
		// Today's conversion in main, kept term for term so the hand-wired
		// Device reads bit for bit as before: the node voltage, then the
		// Probe as the upper leg. Equal to 1000·(1023 − c)/c.
		v := (float64(c) / FullScale) * 3.3
		return ((3.3 * FixedResistance) - (v * FixedResistance)) / v
	}
	return FixedResistance * float64(c) / float64(FullScale-c)
}

// Correction is the °F offset added to a valid reading on port (0 is the
// Smoker Port, 1–4 the Food Ports). ProbeHigh uses the hand-wired Device's
// offsets; ProbeLow uses zero for every Port until the Owner sets
// Calibration (#302).
func (d Divider) Correction(port int) float64 {
	if d != ProbeHigh || port < 0 || port >= Ports {
		return 0
	}
	return probeHighCorrections[port]
}
