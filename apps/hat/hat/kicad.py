"""Writes a circuit described in `circuit.py` as a KiCad 9 symbol library and schematic.

Every pin is joined to its net by a global label placed exactly on the pin's end, so the drawing is
plain but the connectivity KiCad reads is exactly the one the code declares. Unused pins get a
no-connect flag. UUIDs derive from names, so regenerating an unchanged circuit gives identical files.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field

GRID = 2.54
PIN_LEN = 2.54
NS = uuid.UUID("6f1c3a52-7d0b-4c5e-9a43-3b0d2a1e8c11")

LEFT, RIGHT = "L", "R"


@dataclass
class Pin:
    number: str
    name: str
    kind: str  # KiCad electrical type: passive, input, output, power_in, ...
    side: str = LEFT


@dataclass
class Symbol:
    name: str
    ref_prefix: str
    pins: list[Pin]
    width: float = 2 * GRID  # half-width of the body
    description: str = ""
    power_flag: bool = False

    def pin_positions(self):
        """(pin, x, y, angle) in symbol coordinates (y up), the point a wire joins."""
        left = [p for p in self.pins if p.side == LEFT]
        right = [p for p in self.pins if p.side == RIGHT]
        rows = max(len(left), len(right), 1)
        top = (rows - 1) * GRID / 2
        top = round(top / GRID) * GRID
        out = []
        for i, p in enumerate(left):
            out.append((p, -(self.width + PIN_LEN), top - i * GRID, 0))
        for i, p in enumerate(right):
            out.append((p, self.width + PIN_LEN, top - i * GRID, 180))
        return out

    def height(self):
        rows = max(sum(p.side == LEFT for p in self.pins), sum(p.side == RIGHT for p in self.pins), 1)
        return rows * GRID


@dataclass
class Part:
    ref: str
    symbol: Symbol
    value: str
    footprint: str
    at: tuple[float, float]
    nets: dict[str, str]  # pin number -> net name; pins left out get a no-connect flag
    fields: dict[str, str] = field(default_factory=dict)
    dnp: bool = False
    in_bom: bool = True  # False for a part bought and soldered by hand, outside JLCPCB's BOM


def _u(*names) -> str:
    return str(uuid.uuid5(NS, "/".join(names)))


def _q(s: str) -> str:
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _f(x: float) -> str:
    x = round(x, 4)
    return str(int(x)) if x == int(x) else f"{x:g}"


def _effects(hide=False, justify=None):
    j = f" (justify {justify})" if justify else ""
    h = " (hide yes)" if hide else ""
    return f"(effects (font (size 1.27 1.27)){j}{h})"


def _prop(name, val, x, y, hide=False):
    return f"(property {_q(name)} {_q(val)} (at {_f(x)} {_f(y)} 0) {_effects(hide)})"


def symbol_def(sym: Symbol, lib_prefix: str = "") -> str:
    name = lib_prefix + sym.name
    if sym.power_flag:
        return f"""(symbol {_q(name)} (power) (pin_numbers (hide yes)) (pin_names (offset 0) (hide yes))
  (exclude_from_sim no) (in_bom yes) (on_board yes)
  {_prop("Reference", "#FLG", 0, 1.905, hide=True)}
  {_prop("Value", "PWR_FLAG", 0, 3.81)}
  {_prop("Footprint", "", 0, 0, hide=True)}
  {_prop("Datasheet", "", 0, 0, hide=True)}
  {_prop("Description", "Special symbol for telling ERC where power comes from", 0, 0, hide=True)}
  (symbol "{sym.name}_0_0" (pin power_out line (at 0 0 90) (length 0) (name "" {_effects()}) (number "1" {_effects()})))
  (symbol "{sym.name}_0_1" (polyline (pts (xy 0 0) (xy 0 1.27) (xy -1.016 1.905) (xy 0 2.54) (xy 1.016 1.905) (xy 0 1.27)) (stroke (width 0) (type default)) (fill (type none))))
  (embedded_fonts no))"""
    h = sym.height() / 2
    pins = []
    for p, x, y, a in sym.pin_positions():
        pins.append(
            f"(pin {p.kind} line (at {_f(x)} {_f(y)} {a}) (length {_f(PIN_LEN)}) "
            f"(name {_q(p.name)} {_effects()}) (number {_q(p.number)} {_effects()}))"
        )
    pin_text = "\n    ".join(pins)
    return f"""(symbol {_q(name)} (pin_names (offset 0.508)) (exclude_from_sim no) (in_bom yes) (on_board yes)
  {_prop("Reference", sym.ref_prefix, 0, h + 1.27)}
  {_prop("Value", sym.name, 0, -h - 1.27)}
  {_prop("Footprint", "", 0, 0, hide=True)}
  {_prop("Datasheet", "", 0, 0, hide=True)}
  {_prop("Description", sym.description, 0, 0, hide=True)}
  (symbol "{sym.name}_0_1" (rectangle (start {_f(-sym.width)} {_f(h)}) (end {_f(sym.width)} {_f(-h)}) (stroke (width 0.254) (type default)) (fill (type background))))
  (symbol "{sym.name}_1_1"
    {pin_text})
  (embedded_fonts no))"""


def symbol_library(symbols: list[Symbol]) -> str:
    body = "\n".join(symbol_def(s) for s in symbols)
    return f"""(kicad_symbol_lib (version 20241209) (generator "meatgeek_hat_gen") (generator_version "9.0")
{body}
)
"""


def schematic(project: str, lib: str, symbols: list[Symbol], parts: list[Part],
              flags: list[tuple[str, tuple[float, float]]], title: str) -> str:
    root = _u(project, "root")
    items = []
    for part in parts:
        items.extend(_instance(project, root, lib, part))
    for i, (net, (x, y)) in enumerate(flags):
        ref = f"#FLG0{i + 1:02d}"
        flag_sym = next(s for s in symbols if s.power_flag)
        p = Part(ref, flag_sym, "PWR_FLAG", "", (x, y), {"1": net})
        items.extend(_instance(project, root, lib, p))
    libs = "\n".join(symbol_def(s, lib + ":") for s in symbols)
    body = "\n".join(items)
    return f"""(kicad_sch (version 20250114) (generator "meatgeek_hat_gen") (generator_version "9.0")
(uuid "{root}")
(paper "A3")
(title_block (title {_q(title)}) (comment 1 "Generated by apps/hat/generate.py. Do not edit by hand."))
(lib_symbols
{libs}
)
{body}
(sheet_instances (path "/" (page "1")))
(embedded_fonts no)
)
"""


def _instance(project, root, lib, part: Part):
    sym = part.symbol
    x0, y0 = part.at
    h = sym.height() / 2
    props = [
        _prop("Reference", part.ref, x0, y0 - h - 1.27, hide=sym.power_flag),
        _prop("Value", part.value, x0, y0 + h + 1.27),
        _prop("Footprint", part.footprint, x0, y0, hide=True),
        _prop("Datasheet", "", x0, y0, hide=True),
        _prop("Description", "", x0, y0, hide=True),
    ]
    for k, v in part.fields.items():
        props.append(_prop(k, v, x0, y0, hide=True))
    pins = "\n  ".join(f"(pin {_q(p.number)} (uuid \"{_u(project, part.ref, 'pin', p.number)}\"))" for p in sym.pins) \
        if not sym.power_flag else f"(pin \"1\" (uuid \"{_u(project, part.ref, 'pin', '1')}\"))"
    in_bom = "yes" if part.in_bom and not sym.power_flag else "no"
    out = [f"""(symbol (lib_id {_q(lib + ':' + sym.name)}) (at {_f(x0)} {_f(y0)} 0) (unit 1)
  (exclude_from_sim no) (in_bom {in_bom}) (on_board yes) (dnp {"yes" if part.dnp else "no"})
  (uuid "{_u(project, part.ref)}")
  {chr(10).join("  " + p for p in props)}
  {pins}
  (instances (project {_q(project)} (path "/{root}" (reference {_q(part.ref)}) (unit 1)))))"""]

    if sym.power_flag:
        net = part.nets["1"]
        out.append(_label(project, part.ref, "1", net, x0, y0, 270))
        return out
    known = {p.number for p in sym.pins}
    unknown = set(part.nets) - known
    if unknown:
        raise ValueError(f"{part.ref}: no pins {sorted(unknown)} on {sym.name}")
    for p, px, py, angle in sym.pin_positions():
        x, y = x0 + px, y0 - py  # schematic y grows downward
        net = part.nets.get(p.number)
        if net is None:
            out.append(f"(no_connect (at {_f(x)} {_f(y)}) (uuid \"{_u(project, part.ref, 'nc', p.number)}\"))")
        else:
            out.append(_label(project, part.ref, p.number, net, x, y, 180 if angle == 0 else 0))
    return out


def _label(project, ref, pin, net, x, y, angle):
    justify = {0: "left bottom", 180: "right bottom", 270: "right bottom", 90: "left bottom"}[angle]
    # global: the net is named NET, as on the board, not /NET (#457: schematic parity)
    return (f"(global_label {_q(net)} (shape passive) (at {_f(x)} {_f(y)} {angle}) (fields_autoplaced yes) "
            f"{_effects(justify=justify)} (uuid \"{_u(project, ref, 'label', pin)}\"))")
