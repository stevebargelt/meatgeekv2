"""The pcbnew half of route.sh: exports the board to Specctra DSN, or imports Freerouting's session
and pours ground. Run with KiCad's Python (route.sh finds it).

  route.py export <board.dsn>   write the DSN Freerouting reads
  route.py import <board.ses>   load the routed session, add GND stitching vias, add GND zones on
                                F.Cu and B.Cu over the whole board, fill them, join any copper of a
                                net still left apart, and save the board
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

import pcbnew

HERE = Path(__file__).resolve().parent
BOARD = HERE / "kicad" / "meatgeek-hat.kicad_pcb"
OX, OY, W, H = 100.0, 60.0, 65.0, 56.5  # layout.py's outline, on the sheet
# GND stitching vias join the F.Cu pour to the B.Cu pour: a row along each edge and a grid across the
# board every STITCH mm, no two closer than STITCH_MIN. A via goes only where it clears every other net's copper, the parts'
# courtyards and the rule areas (the vent, the 3 mm rings round the holes).
STITCH = 6.0
STITCH_MIN = 5.0  # the closest two stitching vias come
EDGE = 1.0  # the edge rows' distance from the outline
EDGE_MIN = 0.65  # the nearest a via's centre comes to the outline: its radius, 0.3 mm and a margin
VIA_SIZE, VIA_DRILL = 0.6, 0.3
MARGIN = 0.05  # added to each item's own clearance (its net class's, 0.3 mm for Analog)


def mm(x, y):
    return pcbnew.VECTOR2I(pcbnew.FromMM(OX + x), pcbnew.FromMM(OY + y))


def add_ground_zone(board, layer):
    z = pcbnew.ZONE(board)
    z.SetLayer(layer)
    z.SetNet(board.FindNet("GND"))
    z.SetZoneName(f"GND {board.GetLayerName(layer)}")
    z.SetLocalClearance(pcbnew.FromMM(0.3))
    z.SetMinThickness(pcbnew.FromMM(0.25))
    # thermal reliefs on through-hole pads, so a normal iron can solder the jacks, SW1, J7, J8 and JP1
    # to GND (#457), all but SOLID_GND's; surface-mount pads keep a solid join for the reflow oven
    z.SetPadConnection(pcbnew.ZONE_CONNECTION_THT_THERMAL)
    z.SetThermalReliefGap(pcbnew.FromMM(0.3))
    z.SetThermalReliefSpokeWidth(pcbnew.FromMM(0.5))
    z.SetIslandRemovalMode(pcbnew.ISLAND_REMOVAL_MODE_ALWAYS)
    for x, y in ((0, 0), (W, 0), (W, H), (0, H)):
        z.AppendCorner(mm(x, y), -1)  # a SHAPE_POLY_SET handed to SetOutline crashes the save
    board.Add(z)
    return z


# Header pins 2.54 mm apart in rows of tracks: there the pour between pins breaks into islands, and a
# thermal relief's spokes reach only those, which the DRC rejects as starved. Their GND pads join solid.
SOLID_GND = ("J1", "J9")


def solid_gnd_pads(board):
    for fp in board.GetFootprints():
        if fp.GetReference() in SOLID_GND:
            for pad in fp.Pads():
                if pad.GetNetname() == "GND":
                    pad.SetLocalZoneConnection(pcbnew.ZONE_CONNECTION_FULL)


def stitch_points():
    """The candidate points: each edge row swept every 0.25 mm, then an inner grid every STITCH mm."""
    def along(lo, hi):
        n = max(1, round((hi - lo) / STITCH))
        return [lo + (hi - lo) * i / n for i in range(n + 1)]
    sweep_x = [EDGE + 0.25 * i for i in range(int((W - 2 * EDGE) / 0.25) + 1)]
    sweep_y = [EDGE + 0.25 * i for i in range(int((H - 2 * EDGE) / 0.25) + 1)]
    edges = [(x, y) for y in (EDGE, H - EDGE) for x in sweep_x] + [(x, y) for x in (EDGE, W - EDGE) for y in sweep_y]
    inner = [(x, y) for x in along(EDGE + STITCH / 2, W - EDGE - STITCH / 2)
             for y in along(EDGE + STITCH / 2, H - EDGE - STITCH / 2)]
    return edges + inner


def _segment_distance(p, a, b):
    (px, py), (ax, ay), (bx, by) = p, a, b
    dx, dy = bx - ax, by - ay
    t = 0.0 if dx == dy == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(ax + t * dx - px, ay + t * dy - py)


class ViaPlacer:
    """Adds GND vias where they clear every other net's copper, the assembled parts' courtyards and
    the rule areas (the vent, the 3 mm rings round the holes)."""

    def __init__(self, board):
        self.board = board
        self.gnd = board.FindNet("GND")
        r = VIA_SIZE / 2
        self.blocked = []  # boxes no via may touch
        for fp in board.GetFootprints():
            if all(pad.GetAttribute() == pcbnew.PAD_ATTRIB_SMD for pad in fp.Pads()):
                # not under a part the assembler places; a through-hole part's body may sit over one
                outline = fp.GetCourtyard(pcbnew.F_CrtYd)
                if outline.OutlineCount():
                    self.blocked.append(_box(outline.BBox(), r))
            for pad in fp.Pads():
                self.blocked.append(_box(pad.GetBoundingBox(), r + _clearance(pad)))
        self.tracks = []  # (start, end, how near a via's centre may come) for every track and via
        for t in board.GetTracks():
            if t.GetClass() == "PCB_VIA":
                p = _at(t.GetPosition())
                self.tracks.append((p, p, pcbnew.ToMM(t.GetWidth(pcbnew.F_Cu)) / 2 + r + _clearance(t)))
            else:
                self.tracks.append((_at(t.GetStart()), _at(t.GetEnd()),
                                    pcbnew.ToMM(t.GetWidth()) / 2 + r + _clearance(t)))
        self.rules = [z for z in board.Zones() if z.GetIsRuleArea()]

    def fits(self, x, y):
        r = VIA_SIZE / 2
        return (EDGE_MIN <= x <= W - EDGE_MIN and EDGE_MIN <= y <= H - EDGE_MIN
                and not any(b[0] <= x <= b[2] and b[1] <= y <= b[3] for b in self.blocked)
                and not any(_segment_distance((x, y), a, b) < d for a, b, d in self.tracks)
                and not any(z.Outline().Collide(mm(x, y), pcbnew.FromMM(r + MARGIN)) for z in self.rules))

    def add(self, x, y):
        via = pcbnew.PCB_VIA(self.board)
        via.SetPosition(mm(x, y))
        via.SetWidth(pcbnew.FromMM(VIA_SIZE))
        via.SetDrill(pcbnew.FromMM(VIA_DRILL))
        via.SetNet(self.gnd)
        self.board.Add(via)
        self.tracks.append(((x, y), (x, y), VIA_SIZE + 0.3))
        return via


def _clearance(item, net="GND"):
    """The clearance the rules give item, in mm, plus MARGIN, from new copper of net. New copper may
    touch its own net's."""
    if item.GetNetname() == net:
        return 0.0
    return pcbnew.ToMM(item.GetOwnClearance(pcbnew.F_Cu)) + MARGIN


def _at(v):
    return pcbnew.ToMM(v.x) - OX, pcbnew.ToMM(v.y) - OY


def _box(b, grow):
    return (pcbnew.ToMM(b.GetLeft()) - OX - grow, pcbnew.ToMM(b.GetTop()) - OY - grow,
            pcbnew.ToMM(b.GetRight()) - OX + grow, pcbnew.ToMM(b.GetBottom()) - OY + grow)


def add_stitching_vias(placer):
    """A GND via at each stitch point that has room and is STITCH_MIN mm from the others; returns how many."""
    placed = []
    for x, y in stitch_points():
        if all(math.hypot(x - px, y - py) >= STITCH_MIN for px, py in placed) and placer.fits(x, y):
            placer.add(x, y)
            placed.append((x, y))
    return len(placed)


def _uid(item):
    return item.m_Uuid.AsString()


def copper_groups(board, net):
    """net's pads, tracks and vias, grouped by what joins them (pours included): the largest first."""
    board.BuildConnectivity()
    conn = board.GetConnectivity()
    items = [p for fp in board.GetFootprints() for p in fp.Pads() if p.GetNetname() == net]
    items += [t for t in board.GetTracks() if t.GetNetname() == net]
    groups = []  # [ids of every item joined to the group, the group's pads, tracks and vias]
    for item in items:
        for ids, members in groups:
            if _uid(item) in ids:
                members.append(item)
                break
        else:
            groups.append([{_uid(i) for i in conn.GetConnectedItems(item)} | {_uid(item)}, [item]])
    return [members for _, members in sorted(groups, key=lambda g: -len(g[1]))]


def _anchors(items):
    """(x, y, layer) where a new track may end on these items."""
    out = []
    for item in items:
        layers = [l for l in (pcbnew.F_Cu, pcbnew.B_Cu) if item.IsOnLayer(l)]
        if item.GetClass() == "PCB_TRACK":
            out += [(*_at(p), item.GetLayer()) for p in (item.GetStart(), item.GetEnd())]
        else:
            out += [(*_at(item.GetPosition()), l) for l in layers]
    return out


GRID = 0.1  # the maze router's cell, mm
JOIN_WIDTH = 0.2  # join_groups's tracks: they pass between J1's pins
FINE_WIDTH, FINE_GRID = 0.127, 0.05  # its second try, for a piece the first could not reach
VIA_COST = 10.0  # a via costs as much as this many cells of track


class Maze:
    """A grid over both copper layers for join_groups: which cells a track of one net may cross, and
    where it may change layer through a via. Rebuilt after each track it adds."""

    def __init__(self, board, net, width):
        self.nx, self.ny = int(W / GRID) + 1, int(H / GRID) + 1
        self.layers = (pcbnew.F_Cu, pcbnew.B_Cu)
        hw, r = width / 2, VIA_SIZE / 2
        # free[l][i]: a track's centre may pass; via_free[i]: a via's centre may sit (both layers)
        self.free = {l: bytearray([1]) * (self.nx * self.ny) for l in self.layers}
        self.via_free = bytearray([1]) * (self.nx * self.ny)
        edge_t, edge_v = 0.3 + hw + 0.05, EDGE_MIN
        for i in range(self.nx * self.ny):
            x, y = (i % self.nx) * GRID, (i // self.nx) * GRID
            if not (edge_t <= x <= W - edge_t and edge_t <= y <= H - edge_t):
                for l in self.layers:
                    self.free[l][i] = 0
            if not (edge_v <= x <= W - edge_v and edge_v <= y <= H - edge_v):
                self.via_free[i] = 0
        slack = GRID / 2  # a track between two free cell centres strays about this far from both
        for t in board.GetTracks():
            if t.GetNetname() == net:
                continue
            if t.GetClass() == "PCB_VIA":
                s = e = _at(t.GetPosition())
                tw = pcbnew.ToMM(t.GetWidth(pcbnew.F_Cu)) / 2
            else:
                s, e = _at(t.GetStart()), _at(t.GetEnd())
                tw = pcbnew.ToMM(t.GetWidth()) / 2
            c = _clearance(t, net) + slack
            for l in self.layers:
                if t.IsOnLayer(l):
                    self._block_segment(self.free[l], s, e, tw + c + hw)
            self._block_segment(self.via_free, s, e, tw + c + r)
        for fp in board.GetFootprints():
            for pad in fp.Pads():
                if pad.GetNetname() == net:
                    continue
                b = pad.GetBoundingBox()
                box = _box(b, 0)
                c = _clearance(pad, net) + slack
                for l in self.layers:
                    if pad.IsOnLayer(l):
                        self._block_box(self.free[l], box, c + hw)
                self._block_box(self.via_free, box, c + r)
        for z in board.Zones():
            if not z.GetIsRuleArea():
                continue
            box = _box(z.Outline().BBox(), 0)
            for i in self._cells_in(box, r + 0.1):
                p = mm((i % self.nx) * GRID, (i // self.nx) * GRID)
                if z.GetDoNotAllowTracks():
                    for l in self.layers:
                        if z.IsOnLayer(l) and z.Outline().Collide(p, pcbnew.FromMM(hw + 0.05)):
                            self.free[l][i] = 0
                if z.GetDoNotAllowVias() and z.Outline().Collide(p, pcbnew.FromMM(r + 0.05)):
                    self.via_free[i] = 0
        # a via needs its cell free on both layers too
        for i in range(self.nx * self.ny):
            if not (self.free[pcbnew.F_Cu][i] and self.free[pcbnew.B_Cu][i]):
                self.via_free[i] = 0

    def _cells_in(self, box, grow):
        x0, y0 = max(0, int((box[0] - grow) / GRID)), max(0, int((box[1] - grow) / GRID))
        x1, y1 = min(self.nx - 1, int((box[2] + grow) / GRID) + 1), min(self.ny - 1, int((box[3] + grow) / GRID) + 1)
        return [j * self.nx + k for j in range(y0, y1 + 1) for k in range(x0, x1 + 1)]

    def _block_segment(self, grid, s, e, d):
        box = (min(s[0], e[0]), min(s[1], e[1]), max(s[0], e[0]), max(s[1], e[1]))
        for i in self._cells_in(box, d):
            if _segment_distance(((i % self.nx) * GRID, (i // self.nx) * GRID), s, e) < d:
                grid[i] = 0

    def _block_box(self, grid, box, d):
        for i in self._cells_in(box, d):
            x, y = (i % self.nx) * GRID, (i // self.nx) * GRID
            dx, dy = max(box[0] - x, 0, x - box[2]), max(box[1] - y, 0, y - box[3])
            if math.hypot(dx, dy) < d:
                grid[i] = 0

    def cell(self, x, y):
        return int(round(y / GRID)) * self.nx + int(round(x / GRID))

    def route(self, starts, goals):
        """The shortest cell path from any start (x, y, layer) to any goal, as [(x, y, layer)]."""
        import heapq
        goal = {(self.cell(x, y), l) for x, y, l in goals}
        prev, cost = {}, {}
        queue = []
        for x, y, l in starts:
            k = (self.cell(x, y), l)
            prev[k], cost[k] = None, 0.0
            heapq.heappush(queue, (0.0, k))
        steps = [(dx, dy) for dx in (-1, 0, 1) for dy in (-1, 0, 1) if dx or dy]
        found = None
        while queue:
            c, (i, l) = heapq.heappop(queue)
            if c > cost[(i, l)]:
                continue
            if (i, l) in goal:
                found = (i, l)
                break
            x, y = i % self.nx, i // self.nx
            nexts = []
            for dx, dy in steps:
                nx_, ny_ = x + dx, y + dy
                if not (0 <= nx_ < self.nx and 0 <= ny_ < self.ny):
                    continue
                j = ny_ * self.nx + nx_
                # no corner cutting: a diagonal step needs both of its sides free
                if dx and dy and not (self.free[l][y * self.nx + nx_] and self.free[l][ny_ * self.nx + x]):
                    if (j, l) not in goal:
                        continue
                if self.free[l][j] or (j, l) in goal:
                    nexts.append(((j, l), math.hypot(dx, dy)))
            if self.via_free[i]:
                nexts.append(((i, self.layers[1 - self.layers.index(l)]), VIA_COST))
            for k, step in nexts:
                if c + step < cost.get(k, math.inf):
                    prev[k], cost[k] = (i, l), c + step
                    heapq.heappush(queue, (c + step, k))
        if found is None:
            return None
        path = []
        k = found
        while k is not None:
            path.append(((k[0] % self.nx) * GRID, (k[0] // self.nx) * GRID, k[1]))
            k = prev[k]
        return path[::-1]


def join_groups(board, net, width, refill):
    """Joins each piece of net that routing and the pours left apart to the largest piece with
    tracks found on a grid (#388: scripted tracks, not another router pass). Returns how many pieces
    it joined and how many it could not."""
    joined = failed = 0
    while True:
        groups = copper_groups(board, net)
        if len(groups) <= 1 + failed:
            return joined, failed
        group = groups[-1 - failed]
        path = Maze(board, net, width).route(_anchors(group), _anchors(groups[0]))
        if path is None:
            failed += 1
            continue
        _lay_path(board, net, width, group, groups[0], path)
        joined += 1
        print(f"{net}: joined a piece at {path[0][0]:.1f}, {path[0][1]:.1f} to {path[-1][0]:.1f}, {path[-1][1]:.1f}")
        if refill:
            pcbnew.ZONE_FILLER(board).Fill(board.Zones())


RIP_UP_REACH = 2.5  # mm round a stranded piece: other nets' tracks this close are re-laid round it


def rip_up_and_join(board, net):
    """The last try for a piece of net the fine pass could not reach, as SMOKER_ADC at U1 pin 1 was,
    walled in by FOOD1_ADC's track from pin 2 and C2's pads (#457): removes every unlocked track of
    another net within RIP_UP_REACH of the piece, joins net, then joins those nets again. Returns
    how many pieces are left apart, of net and of the nets it moved."""
    groups = copper_groups(board, net)
    if len(groups) <= 1:
        return 0
    anchors = [a for g in groups[1:] for a in _anchors(g)]
    ripped = {}
    for t in list(board.GetTracks()):
        if t.GetNetname() in (net, "GND") or t.IsLocked() or t.GetClass() == "PCB_VIA":
            continue
        s, e = _at(t.GetStart()), _at(t.GetEnd())
        if any(_segment_distance((x, y), s, e) < RIP_UP_REACH for x, y, _ in anchors):
            ripped.setdefault(t.GetNetname(), []).append(t)
    for t in (t for ts in ripped.values() for t in ts):
        board.Remove(t)
    print(f"{net}: re-laying {', '.join(sorted(ripped)) or 'nothing'} round it")
    left = 0
    for n in [net] + sorted(ripped):
        _, n_left = join_groups(board, n, JOIN_WIDTH, refill=False)
        if n_left:
            _, n_left = _fine(lambda: join_groups(board, n, FINE_WIDTH, refill=False))
        left += n_left
    return left


def _fine(join):
    global GRID
    GRID, coarse = FINE_GRID, GRID
    try:
        return join()
    finally:
        GRID = coarse


def _lay_path(board, net, width, group, main, path):
    """Tracks (and vias where the layer changes) along a cell path, from the anchor it starts at to
    the anchor it ends at."""
    def nearest(anchors, x, y, layer):
        return min((a for a in anchors if a[2] == layer), key=lambda a: math.hypot(a[0] - x, a[1] - y))
    first, last = nearest(_anchors(group), *path[0]), nearest(_anchors(main), *path[-1])
    points = [first] + path + [last]
    netinfo = board.FindNet(net)
    runs = [[points[0]]]  # same-layer runs of points
    for p in points[1:]:
        if p[2] != runs[-1][-1][2]:
            via = pcbnew.PCB_VIA(board)
            via.SetPosition(mm(p[0], p[1]))
            via.SetWidth(pcbnew.FromMM(VIA_SIZE))
            via.SetDrill(pcbnew.FromMM(VIA_DRILL))
            via.SetNet(netinfo)
            board.Add(via)
            runs.append([p])
        else:
            runs[-1].append(p)
    for run in runs:
        # keep only the corners
        corners = [run[0]]
        for a, b in zip(run[1:], run[2:]):
            o = corners[-1]
            if abs((a[0] - o[0]) * (b[1] - a[1]) - (a[1] - o[1]) * (b[0] - a[0])) > 1e-6:
                corners.append(a)
        if len(run) > 1:
            corners.append(run[-1])
        for a, b in zip(corners, corners[1:]):
            if math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6:
                continue
            t = pcbnew.PCB_TRACK(board)
            t.SetStart(mm(a[0], a[1]))
            t.SetEnd(mm(b[0], b[1]))
            t.SetWidth(pcbnew.FromMM(width))
            t.SetLayer(a[2])
            t.SetNet(netinfo)
            board.Add(t)


def main():
    global GRID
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
    # Freerouting's vias are 0.8 mm; the project's 0.6 mm via keeps one by the edge clear of it
    for t in board.GetTracks():
        if t.GetClass() == "PCB_VIA" and pcbnew.ToMM(t.GetWidth(pcbnew.F_Cu)) > VIA_SIZE:
            t.SetWidth(pcbnew.FromMM(VIA_SIZE))
            t.SetDrill(pcbnew.FromMM(VIA_DRILL))
    # pick before removing: after a Remove, KiCad 10's Python hands back the board's lists as bare SWIG objects
    stale =[z for z in board.Zones() if z.GetNetname() == "GND" and not z.GetIsRuleArea()]
    placer = ViaPlacer(board)
    print(f"added {add_stitching_vias(placer)} GND stitching vias")
    for z in stale:
        board.Remove(z)
    for layer in (pcbnew.F_Cu, pcbnew.B_Cu):
        add_ground_zone(board, layer)
    solid_gnd_pads(board)
    pcbnew.ZONE_FILLER(board).Fill(board.Zones())
    # Freerouting may leave a connection or two, and a pour may leave GND copper cut off: join each
    # leftover piece with tracks found on a grid. route.sh's design rule check says whether any is left.
    nets = sorted({p.GetNetname() for fp in board.GetFootprints() for p in fp.Pads() if p.GetNetname()})
    for net in nets:
        if net.startswith("unconnected-"):
            continue
        _, left = join_groups(board, net, JOIN_WIDTH, refill=(net == "GND"))
        if left:
            # a second try for what is left: JLCPCB's narrowest track on a finer grid fits between
            # pins and tracks the first pass could not pass (#457)
            _, left = _fine(lambda: join_groups(board, net, FINE_WIDTH, refill=(net == "GND")))
        if left and net != "GND":
            left = rip_up_and_join(board, net)
        if left:
            print(f"{net}: {left} piece(s) left unjoined")
    pcbnew.ZONE_FILLER(board).Fill(board.Zones())
    pcbnew.SaveBoard(str(BOARD), board)
    print(f"routed {len(board.GetTracks())} tracks and vias into {BOARD.relative_to(HERE)}")


if __name__ == "__main__":
    main()
