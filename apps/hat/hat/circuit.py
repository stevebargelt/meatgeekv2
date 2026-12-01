"""The MeatGeek HAT schematic, as code (the spec is issue #383).

The Pi 4 header, the MCP3008 with its analog 3.3V rail, the five Ports, the spare ADC header, the I2C
display header with its level shifters and supply jumper, the e-ink header, the button, the status LED
and the unpopulated HAT ID EEPROM.
"""

from __future__ import annotations

from .kicad import LEFT, RIGHT, Part, Pin, Symbol

PROJECT = "meatgeek-hat"
LIB = "meatgeek_hat"
TITLE = "MeatGeek HAT v1"

# Net names. The netlist test asserts against these.
GND = "GND"
V3V3 = "+3V3"  # the Pi's 3.3V
V3V3A = "+3V3A"  # analog 3.3V, after the ferrite bead
V5 = "+5V"
MOSI, MISO, SCLK, CE0, CE1 = "SPI0_MOSI", "SPI0_MISO", "SPI0_SCLK", "SPI0_CE0", "SPI0_CE1"
EINK_DC, EINK_RST, EINK_BUSY = "EINK_DC", "EINK_RST", "EINK_BUSY"
PI_SDA, PI_SCL = "I2C1_SDA", "I2C1_SCL"  # the Pi side of the level shifters
DISP_SDA, DISP_SCL, DISP_VCC = "DISP_SDA", "DISP_SCL", "DISP_VCC"  # the display side
BUTTON, BUTTON_SW, LED, LED_A = "BUTTON", "BUTTON_SW", "STATUS_LED", "STATUS_LED_A"
ID_SD, ID_SC, EE_WP = "ID_SD", "ID_SC", "EEPROM_WP"
SPARE = {5: "ADC_CH5", 6: "ADC_CH6", 7: "ADC_CH7"}

# --- Symbols -----------------------------------------------------------------------------------

# Pi 4 40-pin header, named by function. Pins are passive: it is a connector.
PI_PIN_NAMES = {
    1: "3V3", 2: "5V", 3: "GPIO2/SDA1", 4: "5V", 5: "GPIO3/SCL1", 6: "GND", 7: "GPIO4", 8: "GPIO14",
    9: "GND", 10: "GPIO15", 11: "GPIO17", 12: "GPIO18", 13: "GPIO27", 14: "GND", 15: "GPIO22",
    16: "GPIO23", 17: "3V3", 18: "GPIO24", 19: "GPIO10/MOSI", 20: "GND", 21: "GPIO9/MISO",
    22: "GPIO25", 23: "GPIO11/SCLK", 24: "GPIO8/CE0", 25: "GND", 26: "GPIO7/CE1", 27: "ID_SD",
    28: "ID_SC", 29: "GPIO5", 30: "GND", 31: "GPIO6", 32: "GPIO12", 33: "GPIO13", 34: "GND",
    35: "GPIO19", 36: "GPIO16", 37: "GPIO26", 38: "GPIO20", 39: "GND", 40: "GPIO21",
}
PI_HEADER = Symbol(
    "Pi4_GPIO_Header", "J",
    [Pin(str(n), PI_PIN_NAMES[n], "passive", LEFT if n % 2 else RIGHT) for n in range(1, 41)],
    width=7 * 2.54, description="Raspberry Pi 4 40-pin header, 2x20 2.54mm female socket",
)

MCP3008 = Symbol(
    "MCP3008", "U",
    [Pin(str(i + 1), f"CH{i}", "input", LEFT) for i in range(8)]
    + [
        Pin("16", "VDD", "power_in", RIGHT),
        Pin("15", "VREF", "power_in", RIGHT),
        Pin("13", "CLK", "input", RIGHT),
        Pin("12", "DOUT", "output", RIGHT),
        Pin("11", "DIN", "input", RIGHT),
        Pin("10", "~{CS}/SHDN", "input", RIGHT),
        Pin("14", "AGND", "power_in", RIGHT),
        Pin("9", "DGND", "power_in", RIGHT),
    ],
    width=3 * 2.54, description="8-channel 10-bit SPI ADC, SOIC-16",
)


def _two_pin(name, prefix, n1="~", n2="~", desc=""):
    return Symbol(name, prefix, [Pin("1", n1, "passive", LEFT), Pin("2", n2, "passive", RIGHT)],
                  width=2.54, description=desc)


R = _two_pin("R", "R", desc="Resistor")
C = _two_pin("C", "C", desc="Capacitor")
FB = _two_pin("FerriteBead", "FB", desc="Ferrite bead")
TVS = _two_pin("D_TVS", "D", "K", "A", desc="Unidirectional TVS / ESD diode, pin 1 cathode")
JACK = Symbol(
    "AudioJack3", "J",
    [Pin("T", "T", "passive", LEFT), Pin("R", "R", "passive", LEFT), Pin("S", "S", "passive", LEFT)],
    width=2.54, description="3.5mm stereo jack: tip, ring, sleeve",
)
LED_SYM = _two_pin("LED", "D", "K", "A", desc="LED, pin 1 cathode")
SWITCH = _two_pin("SW_Push", "SW", desc="Push button, normally open")
NMOS = Symbol(
    "Q_NMOS_GSD", "Q",
    [Pin("1", "G", "input", LEFT), Pin("2", "S", "passive", RIGHT), Pin("3", "D", "passive", RIGHT)],
    width=2.54, description="N-channel MOSFET, SOT-23 pinout 1 G, 2 S, 3 D",
)
EEPROM = Symbol(
    "24C32", "U",
    [Pin("1", "A0", "input", LEFT), Pin("2", "A1", "input", LEFT), Pin("3", "A2", "input", LEFT),
     Pin("4", "VSS", "power_in", LEFT), Pin("8", "VCC", "power_in", RIGHT), Pin("7", "WP", "input", RIGHT),
     Pin("6", "SCL", "input", RIGHT), Pin("5", "SDA", "bidirectional", RIGHT)],
    width=2 * 2.54, description="32Kbit I2C EEPROM, SOIC-8",
)


def _header(n):
    return Symbol(f"Conn_01x{n:02d}", "J", [Pin(str(i), f"Pin_{i}", "passive", LEFT) for i in range(1, n + 1)],
                  width=2.54, description=f"1x{n} 2.54mm pin header")


HDR3, HDR4, HDR5, HDR8 = _header(3), _header(4), _header(5), _header(8)
PWR_FLAG = Symbol("PWR_FLAG", "#FLG", [], power_flag=True)

SYMBOLS = [PI_HEADER, MCP3008, R, C, FB, TVS, JACK, LED_SYM, SWITCH, NMOS, EEPROM,
           HDR3, HDR4, HDR5, HDR8, PWR_FLAG]

# --- Parts -------------------------------------------------------------------------------------
# LCSC part numbers and JLCPCB Basic/Extended class. See README "Parts" for why each Extended part.

FP_R0603 = "Resistor_SMD:R_0603_1608Metric"
FP_C0603 = "Capacitor_SMD:C_0603_1608Metric"
FP_C0805 = "Capacitor_SMD:C_0805_2012Metric"


def lcsc(part: str, cls: str, mpn: str):
    return {"LCSC": part, "JLC Class": cls, "MPN": mpn}


C100N = lcsc("C14663", "Basic", "CC0603KRX7R9BB104")
R1K_01 = lcsc("C666921", "Extended", "TD03G1001BT")
R1K = lcsc("C21190", "Basic", "0603WAF1001T5E")
R10K = lcsc("C25804", "Basic", "0603WAF1002T5E")
TVS_3V3 = lcsc("C61148", "Extended", "ESD5Z3.3T1G")


def hand(mpn: str, maker: str):
    """A part JLCPCB neither supplies nor places: the builder buys it and solders it (#387)."""
    return {"MPN": mpn, "Manufacturer": maker, "Source": "DigiKey or Mouser"}


# 9.3 mm wide, so five fit the long edge at a 10 mm pitch clear of the corner holes.
JACK_SJ1 = hand("SJ1-3533NG", "CUI Devices")
FP_JACK = "Connector_Audio:Jack_3.5mm_CUI_SJ1-3533NG_Horizontal"
FP_HDR = "Connector_PinHeader_2.54mm:PinHeader_1x{:02d}_P2.54mm_Vertical"

BSS138 = lcsc("C78284", "Extended", "BSS138")
R3K9 = lcsc("C23018", "Basic", "0603WAF3901T5E")

GND_PINS = (6, 9, 14, 20, 25, 30, 34, 39)


def port_net(label: str, role: str) -> str:
    """A Port's net name: its silkscreen label without spaces, then the role (NODE or ADC)."""
    return f"{label.replace(' ', '')}_{role}"


def port(n: int, label: str, x: float):
    """One Port: 1k 0.1% from the analog rail to the tip node, TVS from the tip to ground, and a
    1k / 100nF low-pass from the tip into ADC channel n. The Probe (Pt1000) sits from tip to ground.
    Port n uses jack J(2+n), D(1+n), R(2n+1) on top, R(2n+2) in series and C(5+n) at the ADC pin."""
    node, adc = port_net(label, "NODE"), port_net(label, "ADC")
    return [
        Part(f"R{2 * n + 1}", R, "1k 0.1%", FP_R0603, (x + 25.4, 139.7), {"1": V3V3A, "2": node}, R1K_01),
        Part(f"J{2 + n}", JACK, label, FP_JACK, (x, 165.1), {"T": node, "R": GND, "S": GND}, JACK_SJ1,
             in_bom=False),
        Part(f"D{1 + n}", TVS, "ESD 3.3V", "Diode_SMD:D_SOD-523", (x + 25.4, 165.1), {"1": node, "2": GND},
             TVS_3V3),
        Part(f"R{2 * n + 2}", R, "1k", FP_R0603, (x + 50.8, 152.4), {"1": node, "2": adc}, R1K),
        Part(f"C{5 + n}", C, "100nF", FP_C0603, (x + 50.8, 177.8), {"1": adc, "2": GND}, C100N),
    ]


PORT_LABELS = ["SMOKER", "FOOD 1", "FOOD 2", "FOOD 3", "FOOD 4"]  # CH0..CH4, silkscreen labels
PORT_ADC = {n: port_net(label, "ADC") for n, label in enumerate(PORT_LABELS)}

PARTS = [
    Part("J1", PI_HEADER, "Pi4_GPIO_2x20", "Connector_PinSocket_2.54mm:PinSocket_2x20_P2.54mm_Vertical",
         (60.96, 101.6),
         {"1": V3V3, "17": V3V3, "2": V5, "4": V5,
          **{str(n): GND for n in GND_PINS},
          "19": MOSI, "21": MISO, "23": SCLK, "24": CE0, "26": CE1,
          "22": EINK_DC, "11": EINK_RST, "18": EINK_BUSY,
          "3": PI_SDA, "5": PI_SCL, "29": BUTTON, "31": LED, "27": ID_SD, "28": ID_SC},
         lcsc("C5124634", "Extended", "BOOMELE 2.54-2*20P")),
    Part("U1", MCP3008, "MCP3008-I/SL", "Package_SO:SOIC-16_3.9x9.9mm_P1.27mm", (190.5, 101.6),
         {**{str(n + 1): PORT_ADC[n] for n in range(5)}, **{str(n + 1): SPARE[n] for n in SPARE},
          "16": V3V3A, "15": V3V3A, "13": SCLK, "12": MISO, "11": MOSI, "10": CE0, "14": GND, "9": GND},
         lcsc("C1520159", "Extended", "MCP3008-I/SL")),
    # Analog 3.3V rail: ferrite bead from the Pi's 3.3V, 10uF and 100nF to ground.
    Part("FB1", FB, "600R@100MHz", "Inductor_SMD:L_0603_1608Metric", (127, 50.8),
         {"1": V3V3, "2": V3V3A}, lcsc("C1002", "Basic", "GZ1608D601TF")),
    Part("C1", C, "10uF", FP_C0805, (127, 63.5), {"1": V3V3A, "2": GND},
         lcsc("C15850", "Basic", "CL21A106KAYNNNE")),
    Part("C2", C, "100nF", FP_C0603, (127, 73.66), {"1": V3V3A, "2": GND}, C100N),
    # MCP3008 decoupling, at VDD and at VREF.
    Part("C3", C, "100nF", FP_C0603, (238.76, 88.9), {"1": V3V3A, "2": GND}, C100N),
    Part("C4", C, "100nF", FP_C0603, (238.76, 99.06), {"1": V3V3A, "2": GND}, C100N),
    # The five Ports: Smoker Port on CH0, Food Ports 1-4 on CH1-CH4, each the same circuit.
    *[p for n, label in enumerate(PORT_LABELS) for p in port(n, label, 30.48 + n * 76.2)],
    # Spare ADC header: CH5, CH6, CH7, analog 3.3V, GND. Nothing else touches CH5-CH7.
    Part("J7", HDR5, "SPARE ADC", FP_HDR.format(5), (266.7, 101.6),
         {"1": SPARE[5], "2": SPARE[6], "3": SPARE[7], "4": V3V3A, "5": GND},
         lcsc("C32713271", "Extended", "HX PZ2.54-1x5P ZZ")),
    # Display supply jumper: a shunt on 1-2 gives the display 5V, on 2-3 the Pi's 3.3V.
    Part("JP1", HDR3, "DISP VCC 5V|3V3", FP_HDR.format(3), (302.26, 50.8),
         {"1": V5, "2": DISP_VCC, "3": V3V3}, lcsc("C32713269", "Extended", "HX PZ2.54-1x3P ZZ")),
    # I2C display header, the common backpack order: GND, VCC, SDA, SCL.
    Part("J8", HDR4, "I2C DISPLAY", FP_HDR.format(4), (365.76, 76.2),
         {"1": GND, "2": DISP_VCC, "3": DISP_SDA, "4": DISP_SCL},
         lcsc("C32713270", "Extended", "HX PZ2.54-1x4P ZZ")),
    # BSS138 level shifters: gate on the Pi's 3.3V, source on the Pi side (the Pi 4's own 1.8k
    # pull-ups), drain on the display side with 10k to the selected display VCC.
    Part("Q1", NMOS, "BSS138", "Package_TO_SOT_SMD:SOT-23", (330.2, 76.2),
         {"1": V3V3, "2": PI_SDA, "3": DISP_SDA}, BSS138),
    Part("Q2", NMOS, "BSS138", "Package_TO_SOT_SMD:SOT-23", (330.2, 96.52),
         {"1": V3V3, "2": PI_SCL, "3": DISP_SCL}, BSS138),
    Part("R11", R, "10k", FP_R0603, (350.52, 50.8), {"1": DISP_VCC, "2": DISP_SDA}, R10K),
    Part("R12", R, "10k", FP_R0603, (350.52, 60.96), {"1": DISP_VCC, "2": DISP_SCL}, R10K),
    # E-ink header, Waveshare's order: VCC, GND, DIN, CLK, CS, DC, RST, BUSY.
    Part("J9", HDR8, "E-INK", FP_HDR.format(8), (40.64, 228.6),
         {"1": V3V3, "2": GND, "3": MOSI, "4": SCLK, "5": CE1, "6": EINK_DC, "7": EINK_RST, "8": EINK_BUSY},
         lcsc("C32713274", "Extended", "HX PZ2.54-1x8P ZZ")),
    # Button: right-angle (side-push) through-hole tactile switch from GPIO5 to ground, through a 1k
    # series resistor so a press cannot short the pin if software ever drives it high (#457). The
    # Pi's internal pull-up; none here.
    Part("R17", R, "1k", FP_R0603, (101.6, 205.74), {"1": BUTTON, "2": BUTTON_SW}, R1K),
    # The switch's pegs are plated pads with no net, so no copper sits near a bare hole (JLCPCB's
    # 0.2 mm rule). Soldered by hand.
    Part("SW1", SWITCH, "BUTTON", "Button_Switch_THT:SW_Tactile_SPST_Angled_PTS645Vx31-2LFS",
         (101.6, 215.9), {"1": BUTTON_SW, "2": GND}, hand("PTS645VL31-2 LFS", "C&K"), in_bom=False),
    # Status LED: active high on GPIO6, through a series resistor, cathode to ground.
    Part("R13", R, "470R", FP_R0603, (101.6, 236.22), {"1": LED, "2": LED_A},
         lcsc("C23179", "Basic", "0603WAF4700T5E")),
    Part("D6", LED_SYM, "STATUS", "LED_SMD:LED_0603_1608Metric", (142.24, 236.22), {"1": GND, "2": LED_A},
         lcsc("C2286", "Basic", "KT-0603R")),
    # HAT ID EEPROM on ID_SD/ID_SC, address 0x50. Not populated: footprints only, for a later revision.
    # WP is pulled up, so the EEPROM is write-protected until WP is tied to ground to program it.
    Part("U2", EEPROM, "24C32", "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm", (190.5, 228.6),
         {"1": GND, "2": GND, "3": GND, "4": GND, "8": V3V3, "7": EE_WP, "6": ID_SC, "5": ID_SD},
         lcsc("C60583", "Extended", "AT24C32D-SSHM-T"), dnp=True),
    Part("R14", R, "3.9k", FP_R0603, (241.3, 215.9), {"1": V3V3, "2": ID_SD},
         R3K9, dnp=True),
    Part("R15", R, "3.9k", FP_R0603, (241.3, 226.06), {"1": V3V3, "2": ID_SC},
         R3K9, dnp=True),
    Part("R16", R, "10k", FP_R0603, (241.3, 236.22), {"1": V3V3, "2": EE_WP}, R10K, dnp=True),
    Part("C10", C, "100nF", FP_C0603, (241.3, 246.38), {"1": V3V3, "2": GND}, C100N, dnp=True),
]

# PWR_FLAGs tell ERC where power enters: GND and +3V3 from the Pi's header, +3V3A after the bead.
FLAGS = [(GND, (101.6, 50.8)), (V3V3A, (152.4, 50.8)), (V3V3, (101.6, 38.1))]
