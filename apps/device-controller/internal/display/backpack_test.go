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

// fakePanel is dc_i2c's Lcd behind dcLCD: it records the rows written.
type fakePanel struct {
	resets  int
	rowErr  error
	row     int
	printed []string
}

func (p *fakePanel) Reset() { p.resets++ }

func (p *fakePanel) SetRow(row int) error {
	p.row = row
	return p.rowErr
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
				return nil, r.dialErr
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
	if r.dev.bus != nil || r.starts != 0 {
		t.Errorf("bus %v, starts %d after a failed dial; want nil, 0", r.dev.bus, r.starts)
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
	r.dev.Start = func(LCDBus) (LCDPanel, error) { return nil, errStart }
	if err := r.dev.Open(); !errors.Is(err, errStart) {
		t.Fatalf("Open = %v; want %v", err, errStart)
	}
	if r.dev.panel != nil {
		t.Errorf("panel kept after a failed start")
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
	if len(r.bus.writes) != 2 {
		t.Errorf("bus writes = %v; want the backlight byte before Open and before the row", r.bus.writes)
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
	r.panel.rowErr = errors.New("invalid position value")
	if err := r.dev.WriteLine(5, "x"); !errors.Is(err, r.panel.rowErr) {
		t.Fatalf("WriteLine = %v; want the row error", err)
	}
	if len(r.panel.printed) != 0 {
		t.Errorf("printed %q after a bad row", r.panel.printed)
	}
}
