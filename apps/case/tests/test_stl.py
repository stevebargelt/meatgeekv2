"""The watertight check itself: a closed mesh passes, one with a hole or a flipped triangle does not."""

from __future__ import annotations

import struct
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from case.stl import open_edges, triangles  # noqa: E402

A, B, C, D = (0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0), (0.0, 0.0, 1.0)
# A tetrahedron, every face wound outward.
TETRA = [(A, C, B), (A, B, D), (A, D, C), (B, C, D)]


def binary_stl(tris) -> bytes:
    out = bytearray(b"\0" * 80) + struct.pack("<I", len(tris))
    for t in tris:
        out += struct.pack("<12fH", 0, 0, 0, *t[0], *t[1], *t[2], 0)
    return bytes(out)


class WatertightTest(unittest.TestCase):
    def test_a_closed_mesh_has_no_open_edges(self):
        self.assertEqual(open_edges(TETRA), [])

    def test_a_missing_triangle_leaves_open_edges(self):
        self.assertEqual(len(open_edges(TETRA[:-1])), 3)

    def test_a_flipped_triangle_is_caught(self):
        a, b, c = TETRA[-1]
        self.assertNotEqual(open_edges(TETRA[:-1] + [(a, c, b)]), [])

    def test_reads_binary_and_ascii_stl(self):
        ascii_stl = "solid t\n" + "".join(
            "facet normal 0 0 0\nouter loop\n" + "".join(f"vertex {x} {y} {z}\n" for x, y, z in t)
            + "endloop\nendfacet\n" for t in TETRA) + "endsolid t\n"
        with tempfile.TemporaryDirectory() as tmp:
            for name, data in (("b.stl", binary_stl(TETRA)), ("a.stl", ascii_stl.encode())):
                with self.subTest(form=name):
                    path = Path(tmp) / name
                    path.write_bytes(data)
                    self.assertEqual(triangles(path), TETRA)


if __name__ == "__main__":
    unittest.main()
