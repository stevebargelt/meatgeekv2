"""The MeatGeek HAT schematic, as code.

This is the tracer bullet: the Pi 4 header, the MCP3008, the analog 3.3V rail and the Smoker Port.
The Food Ports, display headers, button, LED and EEPROM follow (see the spec, issue #383).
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
MOSI, MISO, SCLK, CE0 = "SPI0_MOSI", "SPI0_MISO", "SPI0_SCLK", "SPI0_CE0"
SMOKER_NODE = "SMOKER_NODE"  # divider node = jack tip
SMOKER_ADC = "SMOKER_ADC"  # after the RC filter, at CH0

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
PWR_FLAG = Symbol("PWR_FLAG", "#FLG", [], power_flag=True)

SYMBOLS = [PI_HEADER, MCP3008, R, C, FB, TVS, JACK, PWR_FLAG]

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

GND_PINS = (6, 9, 14, 20, 25, 30, 34, 39)

PARTS = [
    Part("J1", PI_HEADER, "Pi4_GPIO_2x20", "Connector_PinSocket_2.54mm:PinSocket_2x20_P2.54mm_Vertical",
         (60.96, 101.6),
         {"1": V3V3, "17": V3V3, "2": V5, "4": V5,
          **{str(n): GND for n in GND_PINS},
          "19": MOSI, "21": MISO, "23": SCLK, "24": CE0},
         lcsc("C5124634", "Extended", "BOOMELE 2.54-2*20P")),
    Part("U1", MCP3008, "MCP3008-I/SL", "Package_SO:SOIC-16_3.9x9.9mm_P1.27mm", (190.5, 101.6),
         {"1": SMOKER_ADC, "16": V3V3A, "15": V3V3A, "13": SCLK, "12": MISO, "11": MOSI, "10": CE0,
          "14": GND, "9": GND},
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
    # Smoker Port: 1k 0.1% divider top, jack tip on the node, TVS to ground, RC into CH0.
    Part("R1", R, "1k 0.1%", FP_R0603, (127, 139.7), {"1": V3V3A, "2": SMOKER_NODE}, R1K_01),
    Part("J2", JACK, "SMOKER", "Connector_Audio:Jack_3.5mm_CUI_SJ1-3523N_Horizontal", (101.6, 165.1),
         {"T": SMOKER_NODE, "R": GND, "S": GND},
         lcsc("C20182914", "Extended", "CUI SJ1-3523N")),
    Part("D1", TVS, "ESD 3.3V", "Diode_SMD:D_SOD-523", (127, 165.1), {"1": SMOKER_NODE, "2": GND},
         lcsc("C61148", "Extended", "ESD5Z3.3T1G")),
    Part("R2", R, "1k", FP_R0603, (152.4, 152.4), {"1": SMOKER_NODE, "2": SMOKER_ADC}, R1K),
    Part("C5", C, "100nF", FP_C0603, (152.4, 177.8), {"1": SMOKER_ADC, "2": GND}, C100N),
]

# PWR_FLAGs tell ERC where power enters: GND and +3V3 from the Pi's header, +3V3A after the bead.
FLAGS = [(GND, (101.6, 50.8)), (V3V3A, (152.4, 50.8)), (V3V3, (101.6, 38.1))]
