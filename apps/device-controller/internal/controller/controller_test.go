package controller

import (
	"bytes"
	"errors"
	"image"
	"log/slog"
	"math"
	"strings"
	"testing"
	"time"

	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/deviceapi"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/display"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/logging"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/rtd"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/tempunit"
)

var errNoAck = errors.New("write /dev/i2c-1: remote I/O error")

type fakeOLED struct {
	absent, gone bool
	frames       int
}

func (f *fakeOLED) Start() error {
	if f.absent || f.gone {
		return errNoAck
	}
	return nil
}

func (f *fakeOLED) ShowImage(image.Image) error {
	if f.gone {
		return errNoAck
	}
	f.frames++
	return nil
}

type fakeLCD struct {
	absent, gone bool
	smokerRow    string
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
	if row == 3 {
		f.smokerRow = text
	}
	return nil
}

// roomCount is the probe-low ADC count of a Pt1000 at about 70 °F;
// Food Port 3 reads 0 (a rail: no Probe).
const roomCount = 532

type rig struct {
	ctl     *Controller
	store   *deviceapi.Store
	clock   time.Time
	log     *bytes.Buffer
	offset  int   // added to roomCount, to move the readings
	readErr error // every ADC read fails with it
	unit    display.UnitState
}

func (r *rig) read(port int) (int, error) {
	if r.readErr != nil {
		return 0, r.readErr
	}
	if port == 3 {
		return 0, nil
	}
	return roomCount + r.offset, nil
}

func newRig(oled *fakeOLED, lcd *fakeLCD) *rig {
	r := &rig{clock: time.Date(2026, 12, 16, 18, 30, 0, 0, time.UTC), log: &bytes.Buffer{},
		unit: display.UnitState{Unit: tempunit.Fahrenheit, Source: display.UnitTold}}
	log := logging.NewLogger(r.log, slog.LevelInfo)
	now := func() time.Time { return r.clock }
	displays := display.Open(log, now,
		&display.OLED{Candidates: []display.OLEDCandidate{{Addr: 0x3C, Device: oled}}},
		&display.LCD{Device: lcd})
	r.store = deviceapi.NewStore(deviceapi.Status{})
	r.ctl = New(Config{
		Divider:  rtd.ProbeLow,
		Read:     r.read,
		Store:    r.store,
		Displays: displays,
		Unit:     func() display.UnitState { return r.unit },
		Log:      log,
		Now:      now,
	})
	return r
}

// window runs one 5 s window: 100 samples, then the evaluation.
func (r *rig) window() {
	for i := 0; i < windowSize; i++ {
		r.ctl.Sample()
	}
	r.clock = r.clock.Add(5 * time.Second)
	r.ctl.Window()
}

func assertReading(t *testing.T, store *deviceapi.Store, when string) {
	t.Helper()
	temps := store.Status().Temps
	for name, v := range map[string]float64{"smoker": temps.SmokerTemp, "food1": temps.Food1Temp, "food2": temps.Food2Temp, "food4": temps.Food4Temp} {
		if !(v > 60 && v < 85) {
			t.Errorf("%s: %s = %v; want room temperature (60 to 85 °F)", when, name, v)
		}
	}
	if !math.IsNaN(temps.Food3Temp) {
		t.Errorf("%s: food3 = %v; want no reading (NaN)", when, temps.Food3Temp)
	}
}

func TestController_ReadsProbesWithAnyDisplays(t *testing.T) {
	cases := []struct {
		name                   string
		oledAbsent, lcdAbsent  bool
		wantOLEDDraw, wantLCDs bool
	}{
		{name: "no display", oledAbsent: true, lcdAbsent: true},
		{name: "only the OLED", lcdAbsent: true, wantOLEDDraw: true},
		{name: "only the LCD", oledAbsent: true, wantLCDs: true},
		{name: "both", wantOLEDDraw: true, wantLCDs: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			oled, lcd := &fakeOLED{absent: tc.oledAbsent}, &fakeLCD{absent: tc.lcdAbsent}
			r := newRig(oled, lcd)
			for i := 1; i <= 3; i++ {
				r.window()
				assertReading(t, r.store, "window "+string(rune('0'+i)))
			}
			if got := oled.frames > 0; got != tc.wantOLEDDraw {
				t.Errorf("OLED drew %d frames; want drawn=%v", oled.frames, tc.wantOLEDDraw)
			}
			if got := strings.HasPrefix(lcd.smokerRow, "Smoker 7"); got != tc.wantLCDs {
				t.Errorf("LCD Smoker row %q; want drawn=%v", lcd.smokerRow, tc.wantLCDs)
			}
			if strings.Contains(r.log.String(), `"level":"ERROR"`) {
				t.Errorf("a missing display logged an error:\n%s", r.log)
			}
		})
	}
}

func TestController_DisplayGoneMidRun(t *testing.T) {
	oled, lcd := &fakeOLED{}, &fakeLCD{}
	r := newRig(oled, lcd)
	r.window()

	oled.gone, lcd.gone = true, true
	// A display is written, and so found gone, only when its text changes:
	// move the readings by about 5 °F each window.
	for i := 0; i < 6; i++ {
		r.offset = 3 * ((i + 1) % 2)
		r.window()
		assertReading(t, r.store, "after the displays went")
	}
	log := r.log.String()
	if n := strings.Count(log, "display stopped answering"); n != 2 {
		t.Errorf("%d 'stopped answering' lines (OLED and LCD, 6 windows); want 2, one each:\n%s", n, log)
	}
	if n := strings.Count(log, "probe window"); n != 7 {
		t.Errorf("%d probe windows logged; want 7 (the loop kept running)", n)
	}
}

// main.go's schedule: a window of windowSize samples spans 1 s, and a Window
// evaluates every 5 s.
func TestController_Schedule(t *testing.T) {
	if SampleEvery != 10*time.Millisecond || WindowEvery != 5*time.Second {
		t.Errorf("SampleEvery %v, WindowEvery %v; want 10ms, 5s", SampleEvery, WindowEvery)
	}
	if span := windowSize * SampleEvery; span != time.Second {
		t.Errorf("a window of %d samples spans %v; want 1s", windowSize, span)
	}
}

// A failed ADC read is logged at ERROR, and the Port has no reading.
func TestController_ADCReadFailureIsLogged(t *testing.T) {
	r := newRig(&fakeOLED{}, &fakeLCD{})
	r.readErr = errors.New("spi: transfer failed")
	r.window()
	if n := strings.Count(r.log.String(), `"level":"error","msg":"ADC read failed"`); n != windowSize*rtd.Ports {
		t.Errorf("%d 'ADC read failed' lines; want %d (every read)", n, windowSize*rtd.Ports)
	}
	if !math.IsNaN(r.store.Status().Temps.SmokerTemp) {
		t.Errorf("smoker = %v after failed reads; want no reading", r.store.Status().Temps.SmokerTemp)
	}
}

// The displays show the Device's unit; get_status keeps serving Fahrenheit,
// the unit its schema names (#1009).
func TestController_DisplaysShowTheDevicesUnit(t *testing.T) {
	oled, lcd := &fakeOLED{}, &fakeLCD{}
	r := newRig(oled, lcd)
	r.unit = display.UnitState{Unit: tempunit.Celsius, Source: display.UnitTold}
	r.window()
	if !strings.HasPrefix(lcd.smokerRow, "Smoker 2") || !strings.Contains(lcd.smokerRow, " C") {
		t.Errorf("LCD Smoker row %q; want room temperature in °C (about 21 C)", lcd.smokerRow)
	}
	assertReading(t, r.store, "in °C")

	r.unit = display.UnitState{Unit: tempunit.Celsius, Source: display.UnitLastKnown}
	r.window()
	if !strings.HasSuffix(strings.TrimSpace(lcd.smokerRow), " C last") {
		t.Errorf("LCD Smoker row %q; want it to say the unit is the last known", lcd.smokerRow)
	}
}
