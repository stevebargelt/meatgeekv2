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
	got := OLEDText(Readings{225.4, 160.6, 99, -40, 800})
	want := []string{"S 225 F", "1 161", "2 99", "3 -40", "4 800"}
	if !slices.Equal(got, want) {
		t.Errorf("OLEDText = %q; want %q", got, want)
	}
}

func TestOLEDText_NoReading(t *testing.T) {
	got := OLEDText(Readings{nan, nan, 150, nan, math.Inf(1)})
	want := []string{"S unplg", "1 ---", "2 150", "3 ---", "4 ---"}
	if !slices.Equal(got, want) {
		t.Errorf("OLEDText = %q; want %q", got, want)
	}
}

func TestRender_GoldenFrame(t *testing.T) {
	golden(t, "readings", Render(OLEDText(Readings{225.4, 160.6, 99, -40, 800})))
}

func TestRender_GoldenFrame_NoReading(t *testing.T) {
	golden(t, "no-reading", Render(OLEDText(Readings{nan, nan, 150, nan, nan})))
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
	for _, r := range []Readings{{nan, nan, nan, nan, nan}, {-40, 0, 123, 456, 789}, {800, -9, 1, 2, 3}} {
		for _, line := range OLEDText(r) {
			for _, c := range line {
				if _, ok := glyphs[c]; !ok {
					t.Errorf("no glyph for %q (in %q)", c, line)
				}
			}
		}
	}
}

func TestLCDText_Rows(t *testing.T) {
	got := LCDText(Readings{225, 160, nan, 99, nan}, t0)
	want := []string{
		"Food1 160  Food2 ---",
		"Food3 99   Food4 ---",
		"Smoker 225 F        ",
		"Wed Dec 16 18:30    ",
	}
	if !slices.Equal(got, want) {
		t.Errorf("LCDText =\n%q\nwant\n%q", got, want)
	}
	if got := LCDText(Readings{nan, nan, nan, nan, nan}, t0)[2]; got != "Smoker unplg        " {
		t.Errorf("Smoker row with no reading = %q", got)
	}
}

func TestShow_DrawsOncePerChange(t *testing.T) {
	dev := &fakeOLED{}
	clk := &clock{t: t0}
	log, _ := newLog()
	d := Open(log, clk.now, &OLED{Candidates: []OLEDCandidate{{Addr: 0x3C, Device: dev}}})

	r := Readings{225, 160, nan, nan, nan}
	d.Show(r)
	clk.advance(5 * time.Second)
	d.Show(r)
	clk.advance(5 * time.Second)
	d.Show(Readings{225.2, 160, nan, nan, nan}) // rounds to the same text
	if len(dev.frames) != 1 {
		t.Fatalf("frames = %d after three updates with the same text; want 1", len(dev.frames))
	}
	clk.advance(5 * time.Second)
	d.Show(Readings{226, 160, nan, nan, nan})
	if len(dev.frames) != 2 {
		t.Errorf("frames = %d after the text changed; want 2", len(dev.frames))
	}
}

func TestShow_AtMostOncePerSecond(t *testing.T) {
	dev := &fakeOLED{}
	clk := &clock{t: t0}
	log, _ := newLog()
	d := Open(log, clk.now, &OLED{Candidates: []OLEDCandidate{{Addr: 0x3C, Device: dev}}})

	d.Show(Readings{1, 1, 1, 1, 1})
	clk.advance(999 * time.Millisecond)
	d.Show(Readings{2, 2, 2, 2, 2})
	if len(dev.frames) != 1 {
		t.Fatalf("frames = %d within a second; want 1", len(dev.frames))
	}
	clk.advance(time.Millisecond)
	d.Show(Readings{3, 3, 3, 3, 3})
	if len(dev.frames) != 2 {
		t.Errorf("frames = %d a second later; want 2", len(dev.frames))
	}
}

func TestOpen_OLEDAt0x3D(t *testing.T) {
	at3C, at3D := &fakeOLED{absent: true}, &fakeOLED{}
	oled := &OLED{Candidates: []OLEDCandidate{{Addr: 0x3C, Device: at3C}, {Addr: 0x3D, Device: at3D}}}
	log, buf := newLog()
	d := Open(log, (&clock{t: t0}).now, oled)
	d.Show(Readings{225, nan, nan, nan, nan})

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
		d.Show(Readings{float64(200 + i), nan, nan, nan, nan})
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
	d.Show(Readings{200, nan, nan, nan, nan})

	oledDev.gone = true
	for i := 1; i <= 5; i++ {
		clk.advance(5 * time.Second)
		d.Show(Readings{float64(200 + i), nan, nan, nan, nan})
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
	d.Show(Readings{210, nan, nan, nan, nan})
	clk.advance(5 * time.Second)
	d.Show(Readings{210, nan, nan, nan, nan})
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
