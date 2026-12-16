package display

import (
	"errors"
	"slices"
	"testing"
)

// fakeBus is *dc_i2c.I2C: it records each byte and fails every write while
// gone (nothing answers at the address).
type fakeBus struct {
	gone   bool
	writes []byte
}

func (b *fakeBus) Write(buf []byte) (int, error) {
	if b.gone {
		return 0, errNoAck
	}
	b.writes = append(b.writes, buf...)
	return len(buf), nil
}

// fakePanel is dc_i2c's Lcd behind main.go's dcLCD: it records the rows
// written, and SetRow refuses a row outside 1 to 4 as main.go's SetPosition
// does.
type fakePanel struct {
	resets  int
	row     int
	printed []string
}

func (p *fakePanel) Reset() { p.resets++ }

func (p *fakePanel) SetRow(row int) error {
	if row < 1 || row > 4 {
		return errors.New("invalid position value")
	}
	p.row = row
	return nil
}

func (p *fakePanel) Print(text string) error {
	p.printed = append(p.printed, text)
	return nil
}

type backpackRig struct {
	bus     *fakeBus
	panel   *fakePanel
	dialErr error
	dials   int
	starts  int
	dev     *Backpack
}

func newBackpackRig() *backpackRig {
	r := &backpackRig{bus: &fakeBus{}, panel: &fakePanel{}}
	r.dev = &Backpack{
		Dial: func() (LCDBus, error) {
			r.dials++
			if r.dialErr != nil {
				// dc_i2c.New fails with a nil *I2C: a non-nil LCDBus.
				return (*fakeBus)(nil), r.dialErr
			}
			return r.bus, nil
		},
		Start: func(LCDBus) (LCDPanel, error) {
			r.starts++
			return r.panel, nil
		},
	}
	return r
}

func TestBackpack_OpenChecksTheBacklightWriteThenStarts(t *testing.T) {
	r := newBackpackRig()
	if err := r.dev.Open(); err != nil {
		t.Fatalf("Open: %v", err)
	}
	if !slices.Equal(r.bus.writes, []byte{lcdBacklight}) || r.starts != 1 || r.panel.resets != 1 {
		t.Fatalf("writes %v, starts %d, resets %d; want [8], 1, 1", r.bus.writes, r.starts, r.panel.resets)
	}
	if err := r.dev.Open(); err != nil {
		t.Fatalf("second Open: %v", err)
	}
	if r.dials != 1 {
		t.Errorf("dials = %d after two Opens; want 1 (the bus is kept)", r.dials)
	}
}

func TestBackpack_OpenFailsWhenTheBusCannotOpen(t *testing.T) {
	r := newBackpackRig()
	r.dialErr = errors.New("open /dev/i2c-1: no such file or directory")
	if err := r.dev.Open(); !errors.Is(err, r.dialErr) {
		t.Fatalf("Open = %v; want the dial error", err)
	}
	if r.starts != 0 {
		t.Errorf("starts = %d after a failed dial; want 0", r.starts)
	}
	// The failed dial's bus is not kept: the next Open dials again.
	r.dialErr = nil
	if err := r.dev.Open(); err != nil {
		t.Fatalf("Open after the bus came back: %v", err)
	}
	if r.dials != 2 {
		t.Errorf("dials = %d; want 2 (a failed dial is retried)", r.dials)
	}
}

func TestBackpack_OpenFailsWhenNothingAnswers(t *testing.T) {
	r := newBackpackRig()
	r.bus.gone = true
	if err := r.dev.Open(); !errors.Is(err, errNoAck) {
		t.Fatalf("Open = %v; want %v", err, errNoAck)
	}
	if r.starts != 0 {
		t.Errorf("starts = %d with no LCD answering; want 0", r.starts)
	}
}

func TestBackpack_OpenFailsWhenStartFails(t *testing.T) {
	r := newBackpackRig()
	errStart := errors.New("lcd init failed")
	// main.go's Start returns dcLCD{lcd} with NewLcd's error: a panel that
	// must not be reset or kept.
	r.dev.Start = func(LCDBus) (LCDPanel, error) { return r.panel, errStart }
	if err := r.dev.Open(); !errors.Is(err, errStart) {
		t.Fatalf("Open = %v; want %v", err, errStart)
	}
	if r.panel.resets != 0 || r.dev.panel != nil {
		t.Errorf("resets %d, panel kept %v after a failed start; want 0, false", r.panel.resets, r.dev.panel != nil)
	}
}

func TestBackpack_WriteLine(t *testing.T) {
	r := newBackpackRig()
	if err := r.dev.Open(); err != nil {
		t.Fatalf("Open: %v", err)
	}
	if err := r.dev.WriteLine(3, "Smoker 225 F"); err != nil {
		t.Fatalf("WriteLine: %v", err)
	}
	if r.panel.row != 3 || !slices.Equal(r.panel.printed, []string{"Smoker 225 F"}) {
		t.Errorf("row %d, printed %q; want 3, [Smoker 225 F]", r.panel.row, r.panel.printed)
	}
	if !slices.Equal(r.bus.writes, []byte{lcdBacklight, lcdBacklight}) {
		t.Errorf("bus writes = %v; want the backlight byte once in Open and once in WriteLine", r.bus.writes)
	}
}

func TestBackpack_WriteLineFailsWhenTheLCDStopsAnswering(t *testing.T) {
	r := newBackpackRig()
	if err := r.dev.Open(); err != nil {
		t.Fatalf("Open: %v", err)
	}
	r.bus.gone = true
	if err := r.dev.WriteLine(1, "Food1 160"); !errors.Is(err, errNoAck) {
		t.Fatalf("WriteLine = %v; want %v", err, errNoAck)
	}
	if len(r.panel.printed) != 0 {
		t.Errorf("printed %q to an LCD that stopped answering", r.panel.printed)
	}
}

func TestBackpack_WriteLineFailsOnABadRow(t *testing.T) {
	r := newBackpackRig()
	if err := r.dev.Open(); err != nil {
		t.Fatalf("Open: %v", err)
	}
	if err := r.dev.WriteLine(5, "x"); err == nil {
		t.Fatal("WriteLine(5) = nil; want the row error")
	}
	if len(r.panel.printed) != 0 {
		t.Errorf("printed %q after a bad row", r.panel.printed)
	}
}
