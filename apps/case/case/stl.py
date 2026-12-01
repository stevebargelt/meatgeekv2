"""Reads an STL file's triangles and says whether the mesh is watertight, with no mesh library."""

from __future__ import annotations

import struct
from collections import Counter
from pathlib import Path

Vertex = tuple[float, float, float]


def triangles(path: Path) -> list[tuple[Vertex, Vertex, Vertex]]:
    data = Path(path).read_bytes()
    if data[:5] == b"solid" and b"facet" in data[:512]:
        verts = [tuple(float(v) for v in line.split()[1:4])
                 for line in data.decode().splitlines() if line.strip().startswith("vertex")]
        return [tuple(verts[i:i + 3]) for i in range(0, len(verts), 3)]
    (n,) = struct.unpack_from("<I", data, 80)
    if len(data) != 84 + 50 * n:
        raise ValueError(f"{path}: {len(data)} bytes, but a binary STL of {n} triangles has {84 + 50 * n}")
    out = []
    for i in range(n):
        v = struct.unpack_from("<12f", data, 84 + 50 * i)
        out.append((tuple(v[3:6]), tuple(v[6:9]), tuple(v[9:12])))
    return out


def open_edges(tris) -> list:
    """Edges that are not shared by exactly two triangles running opposite ways: empty when watertight.

    In a closed, consistently oriented mesh every directed edge a->b appears once and b->a once.
    """
    directed = Counter()
    for a, b, c in tris:
        for e in ((a, b), (b, c), (c, a)):
            directed[e] += 1
    return [e for e, n in directed.items() if n != 1 or directed[(e[1], e[0])] != 1]
