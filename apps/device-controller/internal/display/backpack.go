package display

// Backpack is the 20 × 4 LCD behind its PCF8574 backpack: LCD's LCDDevice.
// main.go gives it davecheney/i2c as Dial and Start; tests give it fakes
// (#1006).
//
// davecheney/i2c's Lcd drops write errors, so Open and WriteLine first write
// the backlight byte to the bus themselves: that write fails when nothing
// answers at the LCD's address, which is how a missing or unplugged LCD is
// noticed.
type Backpack struct {
	Dial  func() (LCDBus, error)
	Start func(bus LCDBus) (LCDPanel, error)
	bus   LCDBus
	panel LCDPanel
}

// LCDBus is the LCD's I2C connection: *dc_i2c.I2C in main.go.
type LCDBus interface {
	Write(buf []byte) (int, error)
}

// LCDPanel is the LCD controller behind the backpack: dcLCD in main.go.
type LCDPanel interface {
	Reset()
	SetRow(row int) error
	Print(text string) error
}

// lcdBacklight is the PCF8574 byte with only the backlight pin (P3) high.
const lcdBacklight = 0x08

// Open connects the bus once, checks the LCD answers, then initialises it.
func (d *Backpack) Open() error {
	if d.bus == nil {
		bus, err := d.Dial()
		if err != nil {
			return err
		}
		d.bus = bus
	}
	if _, err := d.bus.Write([]byte{lcdBacklight}); err != nil {
		return err
	}
	panel, err := d.Start(d.bus)
	if err != nil {
		return err
	}
	panel.Reset()
	d.panel = panel
	return nil
}

// WriteLine writes text on row (1 to 4), failing when the LCD stopped
// answering.
func (d *Backpack) WriteLine(row int, text string) error {
	if _, err := d.bus.Write([]byte{lcdBacklight}); err != nil {
		return err
	}
	if err := d.panel.SetRow(row); err != nil {
		return err
	}
	return d.panel.Print(text)
}
