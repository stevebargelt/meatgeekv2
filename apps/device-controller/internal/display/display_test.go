package display

import (
	"bytes"
	"errors"
	"flag"
	"image"
	"log/slog"
	"math"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/logging"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/tempunit"
)

var update = flag.Bool("update", false, "rewrite the golden frames in testdata/")

var nan = math.NaN()

// t0 is the tests' clock: no wall clock.
var t0 = time.Date(2026, 12, 16, 18, 30, 0, 0, time.UTC)

type clock struct{ t time.Time }

func (c *clock) now() time.Time          { return c.t }
func (c *clock) advance(d time.Duration) { c.t = c.t.Add(d) }

// fakeOLED is an SSD1309 at one address: absent fails Start, gone fails
// every call from then on.
type fakeOLED struct {
	absent bool
	gone   bool
	starts int
	frames []*image.Gray
}

var errNoAck = errors.New("write /dev/i2c-1: remote I/O error")

func (f *fakeOLED) Start() error {
	f.starts++
	if f.absent || f.gone {
		return errNoAck
	}
	return nil
}

func (f *fakeOLED) ShowImage(img image.Image) error {
	if f.gone {
		return errNoAck
	}
	f.frames = append(f.frames, img.(*image.Gray))
	return nil
}

// fakeLCD is the 20 × 4 LCD.
type fakeLCD struct {
	absent bool
	gone   bool
	writes int
	rows   [5]string
}

func (f *fakeLCD) Open() error {
	if f.absent || f.gone {
		return errNoAck
	}
	return nil
}

func (f *fakeLCD) WriteLine(row int, text string) error {
	if f.gone {
		return errNoAck
	}
	f.writes++
	f.rows[row] = text
	return nil
}

func newLog() (*slog.Logger, *bytes.Buffer) {
	var buf bytes.Buffer
	return logging.NewLogger(&buf, slog.LevelInfo), &buf
}

// ascii is a frame as text, '#' lit and '.' dark, one line per pixel row.
func ascii(img *image.Gray) string {
	var b strings.Builder
	for y := 0; y < OLEDHeight; y++ {
		for x := 0; x < OLEDWidth; x++ {
			if img.GrayAt(x, y).Y != 0 {
				b.WriteByte('#')
			} else {
				b.WriteByte('.')
			}
		}
		b.WriteByte('\n')
	}
	return b.String()
}

func golden(t *testing.T, name string, img *image.Gray) {
	t.Helper()
	path := "testdata/" + name + ".txt"
	got := ascii(img)
	if *update {
		if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read golden %s: %v (go test ./internal/display -update writes it)", path, err)
	}
	if got != string(want) {
		t.Errorf("frame differs from %s; got:\n%s", path, got)
	}
}

func TestOLEDText_KnownReadings(t *testing.T) {
	got := OLEDText(Readings{225.4, 160.6, 99, -40, 800}, told(tempunit.Fahrenheit))
	want := []string{"S 225 F", "1 161", "2 99", "3 -40", "4 800", ""}
	if !slices.Equal(got, want) {
		t.Errorf("OLEDText = %q; want %q", got, want)
	}
}

func TestOLEDText_NoReading(t *testing.T) {
	got := OLEDText(Readings{nan, nan, 150, nan, math.Inf(1)}, told(tempunit.Fahrenheit))
	// No Smoker reading to carry the unit: the status line names it.
	want := []string{"S unplg", "1 ---", "2 150", "3 ---", "4 ---", "F"}
	if !slices.Equal(got, want) {
		t.Errorf("OLEDText = %q; want %q", got, want)
	}
	if got := OLEDText(Readings{nan, 70, nan, nan, nan}, told(tempunit.Celsius)); got[5] != "C" {
		t.Errorf("°C status line with no Smoker reading = %q; want C", got[5])
	}
}

func TestRender_GoldenFrame(t *testing.T) {
	golden(t, "readings", Render(OLEDText(Readings{225.4, 160.6, 99, -40, 800}, told(tempunit.Fahrenheit))))
}

func TestRender_GoldenFrame_NoReading(t *testing.T) {
	golden(t, "no-reading", Render(OLEDText(Readings{nan, nan, 150, nan, nan}, told(tempunit.Fahrenheit))))
}

// Every line fits the panel: the widest Smoker and Food text, drawn at their
// scale, stays inside 128 px, and the two Food cells of a row never touch.
func TestRender_WidestTextFits(t *testing.T) {
	for _, s := range []string{"S 800 F", "S -40 F", "S unplg"} {
		if w := textWidth(s, smokerScale); w > OLEDWidth {
			t.Errorf("%q is %d px wide at %d×; the panel is %d", s, w, smokerScale, OLEDWidth)
		}
	}
	cell := textWidth("1 -40", foodScale)
	if gap := OLEDWidth - 2*cell; gap < foodScale*2 {
		t.Errorf("two widest Food cells leave a %d px gap; want at least %d", gap, foodScale*2)
	}
	if foodRow2Y+glyphH*foodScale > OLEDHeight {
		t.Errorf("the second Food row ends at %d; the panel is %d tall", foodRow2Y+glyphH*foodScale, OLEDHeight)
	}
}

// Every character the OLED's text can hold has a glyph.
func TestFont_CoversOLEDText(t *testing.T) {
	for _, u := range everyUnitState {
		for _, r := range []Readings{{nan, nan, nan, nan, nan}, {-40, 0, 123, 456, 789}, {800, -9, 1, 2, 3}} {
			for _, line := range OLEDText(r, u) {
				for _, c := range line {
					if _, ok := glyphs[c]; !ok {
						t.Errorf("no glyph for %q (in %q)", c, line)
					}
				}
			}
		}
	}
}

func TestLCDText_Rows(t *testing.T) {
	got := LCDText(Readings{225, 160, nan, 99, nan}, told(tempunit.Fahrenheit), t0)
	want := []string{
		"Food1 160  Food2 ---",
		"Food3 99   Food4 ---",
		"Smoker 225 F        ",
		"Wed Dec 16 18:30    ",
	}
	if !slices.Equal(got, want) {
		t.Errorf("LCDText =\n%q\nwant\n%q", got, want)
	}
	// No Smoker reading: the row still names the unit the Food cells are in.
	if got := LCDText(Readings{nan, nan, nan, nan, nan}, told(tempunit.Fahrenheit), t0)[2]; got != "Smoker unplg F      " {
		t.Errorf("Smoker row with no reading = %q", got)
	}
	if got := LCDText(Readings{nan, 21, nan, nan, nan}, told(tempunit.Celsius), t0)[2]; got != "Smoker unplg C      " {
		t.Errorf("°C Smoker row with no reading = %q", got)
	}
}

func TestShow_DrawsOncePerChange(t *testing.T) {
	dev := &fakeOLED{}
	clk := &clock{t: t0}
	log, _ := newLog()
	d := Open(log, clk.now, &OLED{Candidates: []OLEDCandidate{{Addr: 0x3C, Device: dev}}})

	r := Readings{225, 160, nan, nan, nan}
	d.Show(fahrenheit, r)
	clk.advance(5 * time.Second)
	d.Show(fahrenheit, r)
	clk.advance(5 * time.Second)
	d.Show(fahrenheit, Readings{225.2, 160, nan, nan, nan}) // rounds to the same text
	if len(dev.frames) != 1 {
		t.Fatalf("frames = %d after three updates with the same text; want 1", len(dev.frames))
	}
	clk.advance(5 * time.Second)
	d.Show(fahrenheit, Readings{226, 160, nan, nan, nan})
	if len(dev.frames) != 2 {
		t.Errorf("frames = %d after the text changed; want 2", len(dev.frames))
	}
}

func TestShow_AtMostOncePerSecond(t *testing.T) {
	dev := &fakeOLED{}
	clk := &clock{t: t0}
	log, _ := newLog()
	d := Open(log, clk.now, &OLED{Candidates: []OLEDCandidate{{Addr: 0x3C, Device: dev}}})

	d.Show(fahrenheit, Readings{1, 1, 1, 1, 1})
	clk.advance(999 * time.Millisecond)
	d.Show(fahrenheit, Readings{2, 2, 2, 2, 2})
	if len(dev.frames) != 1 {
		t.Fatalf("frames = %d within a second; want 1", len(dev.frames))
	}
	clk.advance(time.Millisecond)
	d.Show(fahrenheit, Readings{3, 3, 3, 3, 3})
	if len(dev.frames) != 2 {
		t.Errorf("frames = %d a second later; want 2", len(dev.frames))
	}
}

func TestOpen_OLEDAt0x3D(t *testing.T) {
	at3C, at3D := &fakeOLED{absent: true}, &fakeOLED{}
	oled := &OLED{Candidates: []OLEDCandidate{{Addr: 0x3C, Device: at3C}, {Addr: 0x3D, Device: at3D}}}
	log, buf := newLog()
	d := Open(log, (&clock{t: t0}).now, oled)
	d.Show(fahrenheit, Readings{225, nan, nan, nan, nan})

	if len(at3D.frames) != 1 || len(at3C.frames) != 0 {
		t.Errorf("frames at 0x3C=%d 0x3D=%d; want 0 and 1", len(at3C.frames), len(at3D.frames))
	}
	if !strings.Contains(buf.String(), `"display":"oled 0x3D"`) {
		t.Errorf("log does not name the OLED at 0x3D:\n%s", buf)
	}
}

func TestOpen_NoDisplayIsNotFatal(t *testing.T) {
	oledDev := &fakeOLED{absent: true}
	lcdDev := &fakeLCD{absent: true}
	clk := &clock{t: t0}
	log, buf := newLog()
	d := Open(log, clk.now,
		&OLED{Candidates: []OLEDCandidate{{Addr: 0x3C, Device: oledDev}}},
		&LCD{Device: lcdDev})
	for i := 0; i < 5; i++ {
		d.Show(fahrenheit, Readings{float64(200 + i), nan, nan, nan, nan})
		clk.advance(5 * time.Second)
	}
	if n := strings.Count(buf.String(), "display not found"); n != 2 {
		t.Errorf("%d 'display not found' lines; want one per display:\n%s", n, buf)
	}
	if oledDev.starts != 1 {
		t.Errorf("an OLED absent at start was started %d times; want 1 (never retried)", oledDev.starts)
	}
	if strings.Contains(buf.String(), `"level":"ERROR"`) {
		t.Errorf("no display logged an error:\n%s", buf)
	}
}

func TestShow_DisplayGoneMidRun_LoggedOnce(t *testing.T) {
	oledDev := &fakeOLED{}
	lcdDev := &fakeLCD{}
	clk := &clock{t: t0}
	log, buf := newLog()
	d := Open(log, clk.now,
		&OLED{Candidates: []OLEDCandidate{{Addr: 0x3C, Device: oledDev}}},
		&LCD{Device: lcdDev})
	d.Show(fahrenheit, Readings{200, nan, nan, nan, nan})

	oledDev.gone = true
	for i := 1; i <= 5; i++ {
		clk.advance(5 * time.Second)
		d.Show(fahrenheit, Readings{float64(200 + i), nan, nan, nan, nan})
	}
	if n := strings.Count(buf.String(), "display stopped answering"); n != 1 {
		t.Errorf("%d 'stopped answering' lines over 5 frames; want 1:\n%s", n, buf)
	}
	if lcdDev.rows[3] != "Smoker 205 F        " {
		t.Errorf("the LCD stopped updating when the OLED went: Smoker row %q", lcdDev.rows[3])
	}

	// It comes back: logged once, and the current frame drawn.
	oledDev.gone = false
	clk.advance(5 * time.Second)
	d.Show(fahrenheit, Readings{210, nan, nan, nan, nan})
	clk.advance(5 * time.Second)
	d.Show(fahrenheit, Readings{210, nan, nan, nan, nan})
	if n := strings.Count(buf.String(), "display answering again"); n != 1 {
		t.Errorf("%d 'answering again' lines; want 1:\n%s", n, buf)
	}
	if len(oledDev.frames) != 2 {
		t.Errorf("OLED frames = %d; want 2 (before it went, and once back)", len(oledDev.frames))
	}
}

// justifyWithSpaces cuts each side to 9 characters only when the two do not
// fit the row, and only a side longer than 10.
func TestJustifyWithSpaces(t *testing.T) {
	cases := []struct{ left, right, want string }{
		{"abcdefghijk", "12345678", "abcdefghijk 12345678"},  // 19: fits as is
		{"abcdefghijk", "123456789", "abcdefghijk123456789"}, // 20: fits exactly
		{"abcdefghijk", "abcdefghijk", "abcdefghi  abcdefghi"},
		{"abcdefghij", "abcdefghijk", "abcdefghij abcdefghi"}, // 10 is kept
		{"abcdefghijk", "abcdefghij", "abcdefghi abcdefghij"},
	}
	for _, c := range cases {
		if got := justifyWithSpaces(c.left, c.right, LCDColumns); got != c.want {
			t.Errorf("justifyWithSpaces(%q, %q) = %q; want %q", c.left, c.right, got, c.want)
		}
	}
}

// No lines is a blank frame, not a panic.
func TestRender_NoLinesIsBlank(t *testing.T) {
	img := Render(nil)
	for _, p := range img.Pix {
		if p != 0 {
			t.Fatal("Render(nil) lit a pixel; want a blank frame")
		}
	}
}

// told is a unit the Device's settings gave this run.
func told(u tempunit.Unit) UnitState { return UnitState{Unit: u, Source: UnitTold} }

var fahrenheit = told(tempunit.Fahrenheit)

var everyUnitState = []UnitState{
	told(tempunit.Fahrenheit), told(tempunit.Celsius),
	{Unit: tempunit.Celsius, Source: UnitLastKnown}, {Unit: tempunit.Fahrenheit, Source: UnitLastKnown},
	{Unit: tempunit.Fahrenheit, Source: UnitDefault},
}

// With the Device's unit set to °C, both displays show °C (#1009).
func TestOLEDText_Celsius(t *testing.T) {
	got := OLEDText(Readings{225.4, 160.6, 99, -40, 800}, told(tempunit.Celsius))
	want := []string{"S 107 C", "1 71", "2 37", "3 -40", "4 427", ""}
	if !slices.Equal(got, want) {
		t.Errorf("OLEDText = %q; want %q", got, want)
	}
}

func TestLCDText_Celsius(t *testing.T) {
	got := LCDText(Readings{225, 160, nan, 99, -40}, told(tempunit.Celsius), t0)
	want := []string{
		"Food1 71   Food2 ---",
		"Food3 37   Food4 -40",
		"Smoker 107 C        ",
		"Wed Dec 16 18:30    ",
	}
	if !slices.Equal(got, want) {
		t.Errorf("LCDText =\n%q\nwant\n%q", got, want)
	}
}

func TestRender_GoldenFrame_Celsius(t *testing.T) {
	golden(t, "celsius", Render(OLEDText(Readings{225.4, 160.6, 99, -40, 800}, told(tempunit.Celsius))))
}

// With no unit told this run, the displays show the last known unit, or °F
// when there is none, and say which (#1009).
func TestOLEDText_UnitNotToldSaysWhich(t *testing.T) {
	cases := []struct {
		u    UnitState
		want []string
	}{
		{UnitState{Unit: tempunit.Celsius, Source: UnitLastKnown}, []string{"S 107 C", "1 71", "2 ---", "3 ---", "4 ---", "C last known"}},
		{UnitState{Unit: tempunit.Fahrenheit, Source: UnitDefault}, []string{"S 225 F", "1 161", "2 ---", "3 ---", "4 ---", "F default"}},
	}
	for _, c := range cases {
		if got := OLEDText(Readings{225.4, 160.6, nan, nan, nan}, c.u); !slices.Equal(got, c.want) {
			t.Errorf("OLEDText(%+v) = %q; want %q", c.u, got, c.want)
		}
	}
}

func TestLCDText_UnitNotToldSaysWhich(t *testing.T) {
	lastC := UnitState{Unit: tempunit.Celsius, Source: UnitLastKnown}
	dfltF := UnitState{Unit: tempunit.Fahrenheit, Source: UnitDefault}
	cases := []struct {
		r    Readings
		u    UnitState
		want string
	}{
		{Readings{225.4, nan, nan, nan, nan}, lastC, "Smoker 107 C last   "},
		{Readings{-40, nan, nan, nan, nan}, dfltF, "Smoker -40 F dflt   "},
		// No Smoker reading: the row still names the unit the Food cells are in.
		{Readings{nan, 160, nan, nan, nan}, lastC, "Smoker unplg C last "},
		{Readings{nan, 160, nan, nan, nan}, dfltF, "Smoker unplg F dflt "},
	}
	for _, c := range cases {
		got := LCDText(c.r, c.u, t0)[2]
		if got != c.want {
			t.Errorf("Smoker row for %v %+v = %q; want %q", c.r[0], c.u, got, c.want)
		}
		if len(got) != LCDColumns {
			t.Errorf("Smoker row %q is %d characters; want %d", got, len(got), LCDColumns)
		}
	}
}

func TestRender_GoldenFrame_DefaultUnit(t *testing.T) {
	golden(t, "default-unit", Render(OLEDText(Readings{225.4, 160.6, 99, -40, 800}, UnitState{Unit: tempunit.Fahrenheit, Source: UnitDefault})))
}

// The status line sits between the Smoker and the Food rows without touching
// either, and its longest text fits the panel.
func TestRender_StatusLineFits(t *testing.T) {
	if statusY < glyphH*smokerScale+1 {
		t.Errorf("status line at y=%d overlaps the Smoker line (ends at %d)", statusY, glyphH*smokerScale)
	}
	if statusY+glyphH > foodRow1Y-1 {
		t.Errorf("status line ends at %d; the first Food row starts at %d", statusY+glyphH, foodRow1Y)
	}
	for _, u := range everyUnitState {
		if w := textWidth(unitNote(u), 1); w > OLEDWidth {
			t.Errorf("%q is %d px wide; the panel is %d", unitNote(u), w, OLEDWidth)
		}
	}
}

// When the unit changes, the next update redraws even if the readings did not.
func TestShow_UnitChangeRedraws(t *testing.T) {
	dev := &fakeOLED{}
	clk := &clock{t: t0}
	log, _ := newLog()
	d := Open(log, clk.now, &OLED{Candidates: []OLEDCandidate{{Addr: 0x3C, Device: dev}}})
	r := Readings{225, nan, nan, nan, nan}
	d.Show(UnitState{Unit: tempunit.Fahrenheit, Source: UnitDefault}, r)
	clk.advance(5 * time.Second)
	d.Show(told(tempunit.Celsius), r)
	if len(dev.frames) != 2 {
		t.Fatalf("frames = %d; want 2 (the unit changed)", len(dev.frames))
	}
	golden(t, "unit-change", dev.frames[1])
}

// Lines with no status line (the Smoker and four Food Ports only) draw the
// same frame as an empty status line, not a panic.
func TestRender_NoStatusLine(t *testing.T) {
	lines := OLEDText(Readings{225.4, 160.6, 99, -40, 800}, fahrenheit)
	want := Render(lines)
	got := Render(lines[:1+foodLines])
	if !bytes.Equal(got.Pix, want.Pix) {
		t.Error("Render without the status line differs from Render with an empty one")
	}
}
