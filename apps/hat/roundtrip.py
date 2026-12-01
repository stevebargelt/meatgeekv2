"""Checks that KiCad leaves the committed project as it is (#453): opening and saving it must not
dirty git. Run it with KiCad's Python, of the KiCad version the board is saved in (10).

In a copy of kicad/, it loads the board with pcbnew and saves it, as the PCB editor does on Save,
then has KiCad write the project file in full, every default included. The board and the project
file must come out byte for byte as committed, and any other file KiCad leaves must be one
.gitignore ignores.
"""

from __future__ import annotations

import fnmatch
import shutil
import sys
import tempfile
from pathlib import Path

import pcbnew

HERE = Path(__file__).resolve().parent
KICAD_DIR = HERE / "kicad"
NAME = "meatgeek-hat"


def gitignored_in_kicad_dir() -> list[str]:
    """The patterns of apps/hat/.gitignore that match a name directly inside kicad/."""
    patterns = []
    for line in (HERE / ".gitignore").read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        pattern = line.rstrip("/").removeprefix("kicad/")
        if "/" not in pattern:
            patterns.append(pattern)
    return patterns


IGNORED = gitignored_in_kicad_dir()


def main() -> int:
    failures = []
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp) / "kicad"
        shutil.copytree(KICAD_DIR, work, ignore=shutil.ignore_patterns(*IGNORED))
        before = {p.name for p in work.iterdir()}

        board = pcbnew.LoadBoard(str(work / f"{NAME}.kicad_pcb"))
        if not pcbnew.SaveBoard(str(work / f"{NAME}.kicad_pcb"), board):
            failures.append("pcbnew could not save the board")
        full = Path(tmp) / "full"
        full.mkdir()
        pcbnew.GetSettingsManager().SaveProjectCopy(str(full / f"{NAME}.kicad_pro"), board.GetProject())

        for label, written, committed in [
            ("board", work / f"{NAME}.kicad_pcb", KICAD_DIR / f"{NAME}.kicad_pcb"),
            ("project file", work / f"{NAME}.kicad_pro", KICAD_DIR / f"{NAME}.kicad_pro"),
            ("project file, written in full", full / f"{NAME}.kicad_pro", KICAD_DIR / f"{NAME}.kicad_pro"),
        ]:
            if not written.exists():
                failures.append(f"KiCad wrote no {label}")
            elif written.read_bytes() != committed.read_bytes():
                failures.append(f"KiCad {pcbnew.Version()} rewrites the {label}: "
                                f"commit {written.name} as it writes it")

        for name in sorted({p.name for p in work.iterdir()} - before):
            if not any(fnmatch.fnmatch(name, pattern) for pattern in IGNORED):
                failures.append(f"KiCad left {name}, which git does not ignore")

    for failure in failures:
        print(f"FAIL: {failure}")
    if not failures:
        print(f"KiCad {pcbnew.Version()} saves the board and project unchanged")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
