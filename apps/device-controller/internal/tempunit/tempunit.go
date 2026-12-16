// Package tempunit is the unit a temperature is shown to a person in: the
// Device's temperatureUnit (#1009). Readings are measured and stored in
// Fahrenheit; only what is shown converts.
package tempunit

// Unit is the unit a temperature is shown to a person in: the Device's
// temperatureUnit (TemperatureUnit in libs/api-specs common.yaml). Readings
// are measured and stored in Fahrenheit; only what is shown converts (#1009).
// The zero value is Fahrenheit, the contract's default.
type Unit int

const (
	Fahrenheit Unit = iota
	Celsius
)

// ParseUnit reads the contract's TemperatureUnit: "fahrenheit" or "celsius".
func ParseUnit(s string) (Unit, bool) {
	switch s {
	case "fahrenheit":
		return Fahrenheit, true
	case "celsius":
		return Celsius, true
	}
	return Fahrenheit, false
}

// String is the contract's name for u.
func (u Unit) String() string {
	if u == Celsius {
		return "celsius"
	}
	return "fahrenheit"
}

// Symbol is the letter a display shows after a temperature in u.
func (u Unit) Symbol() string {
	if u == Celsius {
		return "C"
	}
	return "F"
}

// Convert is tempF in u.
func (u Unit) Convert(tempF float64) float64 {
	if u == Celsius {
		return (tempF - 32) * 5 / 9
	}
	return tempF
}
