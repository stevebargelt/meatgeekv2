"""The pcbnew half of route.sh: exports the board to Specctra DSN, or imports Freerouting's session
and pours ground. Run with KiCad's Python (route.sh finds it).

  route.py export <board.dsn>   write the DSN Freerouting reads
  route.py import <board.ses>   load the routed session, add GND zones on F.Cu and B.Cu over the
                                whole board, fill them, and save the board
"""

from __future__ import annotations

import sys
from pathlib import Path

import pcbnew

HERE = Path(__file__).resolve().parent
BOARD = HERE / "kicad" / "meatgeek-hat.kicad_pcb"
OX, OY, W, H = 100.0, 60.0, 65.0, 56.5  # layout.py's outline, on the sheet


def mm(x, y):
    return pcbnew.VECTOR2I(pcbnew.FromMM(OX + x), pcbnew.FromMM(OY + y))


def add_ground_zone(board, layer):
    z = pcbnew.ZONE(board)
    z.SetLayer(layer)
    z.SetNet(board.FindNet("GND"))
    z.SetZoneName(f"GND {board.GetLayerName(layer)}")
    z.SetLocalClearance(pcbnew.FromMM(0.3))
    z.SetMinThickness(pcbnew.FromMM(0.25))
    # solid joins: a thermal relief with a spoke cut off by a track counts as starved in the DRC
    z.SetPadConnection(pcbnew.ZONE_CONNECTION_FULL)
    z.SetIslandRemovalMode(pcbnew.ISLAND_REMOVAL_MODE_ALWAYS)
    for x, y in ((0, 0), (W, 0), (W, H), (0, H)):
        z.AppendCorner(mm(x, y), -1)  # a SHAPE_POLY_SET handed to SetOutline crashes the save
    board.Add(z)


def main():
    action, path = sys.argv[1], sys.argv[2]
    board = pcbnew.LoadBoard(str(BOARD))
    if action == "export":
        if not pcbnew.ExportSpecctraDSN(board, path):
            sys.exit("DSN export failed")
        return
    if action != "import":
        sys.exit(__doc__)
    if not pcbnew.ImportSpecctraSES(board, path):
        sys.exit("SES import failed")
    for z in list(board.Zones()):
        if z.GetNetname() == "GND" and not z.GetIsRuleArea():
            board.Remove(z)
    for layer in (pcbnew.F_Cu, pcbnew.B_Cu):
        add_ground_zone(board, layer)
    pcbnew.ZONE_FILLER(board).Fill(board.Zones())
    pcbnew.SaveBoard(str(BOARD), board)
    print(f"routed {len(board.GetTracks())} tracks and vias into {BOARD.relative_to(HERE)}")


if __name__ == "__main__":
    main()
