package tempunit

import "testing"

// ParseUnit reads the contract's TemperatureUnit (common.yaml): fahrenheit or
// celsius, nothing else.
func TestParseUnit(t *testing.T) {
	for in, want := range map[string]Unit{"fahrenheit": Fahrenheit, "celsius": Celsius} {
		got, ok := ParseUnit(in)
		if !ok || got != want {
			t.Errorf("ParseUnit(%q) = %v, %v; want %v, true", in, got, ok, want)
		}
		if got.String() != in {
			t.Errorf("%v.String() = %q; want %q", got, got.String(), in)
		}
	}
	for _, in := range []string{"", "Celsius", "kelvin", "F"} {
		if _, ok := ParseUnit(in); ok {
			t.Errorf("ParseUnit(%q) ok; want false", in)
		}
	}
}

func TestUnit_Symbol(t *testing.T) {
	if Fahrenheit.Symbol() != "F" || Celsius.Symbol() != "C" {
		t.Errorf("symbols = %q, %q; want F, C", Fahrenheit.Symbol(), Celsius.Symbol())
	}
}
