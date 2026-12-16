package display

import (
	"fmt"
	"time"

	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/rtd"
)

// LCDAddress is the 20 × 4 LCD's I2C backpack (PCF8574).
const LCDAddress = 0x27

// LCDColumns is the LCD's width in characters.
const LCDColumns = 20

// LCDDevice is the LCD's hardware: a Backpack over davecheney/i2c in
// main.go, a fake in tests. Open initialises the LCD and fails when nothing
// answers at LCDAddress; WriteLine writes one row (1 to 4) and fails when it
// stopped answering.
type LCDDevice interface {
	Open() error
	WriteLine(row int, text string) error
}

// LCD is the Screen for the 20 × 4 LCD.
type LCD struct {
	Device LCDDevice
}

// Name names the LCD.
func (l *LCD) Name() string { return fmt.Sprintf("lcd 0x%02X", LCDAddress) }

// Open initialises the LCD.
func (l *LCD) Open() error { return l.Device.Open() }

// Text is the LCD's four rows, as the controller always showed them: Food 1
// and 2, Food 3 and 4, the Smoker, then the date and time to the minute.
func (l *LCD) Text(r Readings, now time.Time) []string {
	return LCDText(r, now)
}

// LCDText is the LCD's four rows for r at now, each padded to the full width
// so a shorter row overwrites a longer one.
func LCDText(r Readings, now time.Time) []string {
	rows := []string{
		justifyWithSpaces(rtd.FormatCell("Food1", r[1]), rtd.FormatCell("Food2", r[2]), LCDColumns),
		justifyWithSpaces(rtd.FormatCell("Food3", r[3]), rtd.FormatCell("Food4", r[4]), LCDColumns),
		rtd.Format("Smoker", r[0]),
		now.Format("Mon Jan 2 15:04"),
	}
	for i, row := range rows {
		rows[i] = fmt.Sprintf("%-*s", LCDColumns, row)
	}
	return rows
}

// Draw writes the four rows.
func (l *LCD) Draw(lines []string) error {
	for i, line := range lines {
		if err := l.Device.WriteLine(i+1, line); err != nil {
			return err
		}
	}
	return nil
}

// justifyWithSpaces puts string1 on the left and string2 on the right of a
// maxChars-wide row.
func justifyWithSpaces(string1, string2 string, maxChars int) string {
	if len(string1)+len(string2) > maxChars {
		if len(string1) > 10 {
			string1 = string1[0:9]
		}
		if len(string2) > 10 {
			string2 = string2[0:9]
		}
	}
	spacesCount := maxChars - len(string2)
	return fmt.Sprintf("%-*v%v", spacesCount, string1, string2)
}
