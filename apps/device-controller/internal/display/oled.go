package display

import (
	"fmt"
	"image"
	"image/color"
	"math"
	"time"

	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/rtd"
)

// The OLED: a 2.42" 128 × 64 panel with an SSD1309 controller on the HAT's
// I2C display header J8. The SSD1309 takes the SSD1306 command set at
// 128 × 64, so main.go drives it with Gobot's SSD1306 I2C driver.
const (
	OLEDWidth  = 128
	OLEDHeight = 64
)

// OLEDAddresses are the I2C addresses an SSD1309 module answers at: 0x3C on
// most boards, 0x3D on some (an address jumper on the back).
var OLEDAddresses = []int{0x3C, 0x3D}

// OLEDDevice is the panel's driver: Gobot's *i2c.SSD1306Driver in main.go, a
// fake in tests. Start opens the I2C connection and sends the init sequence;
// it fails when nothing answers at the address.
type OLEDDevice interface {
	Start() error
	ShowImage(img image.Image) error
}

// OLEDCandidate is the driver for one address the panel might answer at.
type OLEDCandidate struct {
	Addr   int
	Device OLEDDevice
}

// OLED is the Screen for the panel. Open drives the first candidate that
// answers.
type OLED struct {
	Candidates []OLEDCandidate
	active     *OLEDCandidate
}

// Name names the panel, with its address once one answered.
func (o *OLED) Name() string {
	if o.active == nil {
		return "oled"
	}
	return fmt.Sprintf("oled 0x%02X", o.active.Addr)
}

// Open starts the panel at the address that answered before, else at the
// first candidate that answers.
func (o *OLED) Open() error {
	if o.active != nil {
		return o.active.Device.Start()
	}
	var errs []error
	for i := range o.Candidates {
		c := &o.Candidates[i]
		err := c.Device.Start()
		if err == nil {
			o.active = c
			return nil
		}
		errs = append(errs, fmt.Errorf("0x%02X: %w", c.Addr, err))
	}
	return fmt.Errorf("no SSD1309 answered: %v", errs)
}

// Text is the OLED's lines: the Smoker first ("S 225 F", drawn large), then
// Food 1 to 4 ("1 225", "2 ---"), with rtd's text rules, then the unit's
// status line (unitNote: empty when the unit was told this run, or just the
// unit letter when the Smoker has no reading).
func (o *OLED) Text(r Readings, u UnitState, _ time.Time) []string {
	return OLEDText(r, u)
}

// OLEDText is the OLED's six lines for r in u.
func OLEDText(r Readings, u UnitState) []string {
	lines := []string{rtd.Format("S", r[0], u.Unit)}
	for port := 1; port < len(r); port++ {
		lines = append(lines, rtd.FormatCell(fmt.Sprint(port), r[port], u.Unit))
	}
	note := unitNote(u)
	if note == "" && (math.IsNaN(r[0]) || math.IsInf(r[0], 0)) {
		// No Smoker reading to carry the unit: the status line says what
		// the Food Ports are in.
		note = u.Unit.Symbol()
	}
	return append(lines, note)
}

// Draw renders the lines and sends the frame.
func (o *OLED) Draw(lines []string) error {
	if o.active == nil {
		return fmt.Errorf("oled not open")
	}
	return o.active.Device.ShowImage(Render(lines))
}

// Where each line goes: the Smoker at 3× (21 px tall, up to 7 characters),
// the unit's status line at 1× (7 px) under it, the Food Ports at 2× (14 px
// tall) in a 2 × 2 grid, Food 1 and 3 on the left, Food 2 and 4
// right-aligned.
const (
	smokerScale = 3
	foodScale   = 2
	statusY     = 22
	foodRow1Y   = 31
	foodRow2Y   = 49
)

// foodLines is how many lines after the Smoker are Food Ports; a line after
// them is the status line.
const foodLines = 4

// Render draws the OLED's lines (OLEDText's shape) into a 128 × 64 frame:
// lit pixels are white, the rest black.
func Render(lines []string) *image.Gray {
	img := image.NewGray(image.Rect(0, 0, OLEDWidth, OLEDHeight))
	if len(lines) > 0 {
		drawText(img, lines[0], 0, 0, smokerScale)
	}
	if len(lines) > 1+foodLines {
		drawText(img, lines[1+foodLines], 0, statusY, 1)
	}
	for i, line := range lines[min(1, len(lines)):min(1+foodLines, len(lines))] {
		y := foodRow1Y
		if i >= 2 {
			y = foodRow2Y
		}
		x := 0
		if i%2 == 1 {
			x = OLEDWidth - textWidth(line, foodScale)
		}
		drawText(img, line, x, y, foodScale)
	}
	return img
}

// textWidth is the drawn width of s at scale: one column of space between
// glyphs, none after the last.
func textWidth(s string, scale int) int {
	n := len([]rune(s))
	if n == 0 {
		return 0
	}
	return (n*(glyphW+1) - 1) * scale
}

func drawText(img *image.Gray, s string, x0, y0, scale int) {
	x := x0
	for _, r := range s {
		g := glyph(r)
		for row := 0; row < glyphH; row++ {
			for col := 0; col < glyphW; col++ {
				if g[row][col] != '#' {
					continue
				}
				for dy := 0; dy < scale; dy++ {
					for dx := 0; dx < scale; dx++ {
						img.SetGray(x+col*scale+dx, y0+row*scale+dy, color.Gray{Y: 0xFF})
					}
				}
			}
		}
		x += (glyphW + 1) * scale
	}
}
