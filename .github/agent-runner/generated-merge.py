#!/usr/bin/env python3
"""generated-merge.py — is a refresh of generated files only the merge of both sides?

    generated-merge.py <base> <head>

agent-update-branch.yml merges the default branch into a pull request that is behind it, runs the
repository's .github/agent-runner/refresh-generated (golden files, snapshots: whatever it writes
from the sources) and holds what that changed as a patch. The update job makes the merge again,
applies the patch with `git apply --index`, and runs this on what is now staged against HEAD (the
merge). <base> is the merge base and <head> the pull request's head before the merge.

The refresh is taken only when it is exactly the merge of both sides: the default branch's
generated files, with the pull request's own change made to them. So every line the refresh adds
must be a line the pull request added somewhere (base..head), and every line it removes one the
pull request removed. A line from anywhere else, such as a generated file the default branch left
stale, is beyond both sides.

It reads git's own account of the staged change, never the patch's text, because the patch comes
from a runner that ran the pull request's code: a path git would unquote, or a header git apply
reads differently, cannot hide a file. And the update pushes with the owner's token, which can
write workflows, so it refuses any staged path under .github/, a binary file, a symlink or
submodule, and a mode change, whatever lines they carry.

Exits 0 when the staged change is only the merge of both sides, 1 when it is not (it prints why),
2 on bad use. Run from the repository, with both commits fetched.
"""
import subprocess
import sys


def git(*args):
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout


def changed_lines(diff):
    """The lines a unified diff from git adds and removes, as two sets, file headers left out."""
    added, removed, in_hunk = set(), set(), False
    for line in diff.splitlines():
        if line.startswith("diff --git "):
            in_hunk = False
        elif line.startswith("@@"):
            in_hunk = True
        elif in_hunk and line.startswith("+"):
            added.add(line[1:])
        elif in_hunk and line.startswith("-"):
            removed.add(line[1:])
    return added, removed


def refused(cached):
    """What the staged change does that a refresh may never do, one line each."""
    why = []
    for path in git("diff", *cached, "--name-only", "-z").split("\0"):
        if path == ".github" or path.startswith(".github/"):
            why.append(f"touches {path} (under .github/)")
    for row in git("diff", *cached, "--numstat", "-z").split("\0"):
        if row.startswith("-\t-\t"):
            why.append(f"changes a binary file: {row[4:]}")
    # --raw -z: ":<old mode> <new mode> <old sha> <new sha> <status>\0<path>\0", one per file.
    fields = git("diff", *cached, "--raw", "-z").split("\0")
    for meta, path in zip(fields[0::2], fields[1::2]):
        old, new = meta.lstrip(":").split(" ")[:2]
        if {old, new} & {"120000", "160000"}:
            why.append(f"writes a symlink or submodule: {path}")
        elif old != "000000" and new != "000000" and old != new:
            why.append(f"changes the mode of {path} ({old} to {new})")
    return why


def main(argv):
    asked = argv in (["-h"], ["--help"])
    if asked or len(argv) != 2:
        print(__doc__.strip(), file=sys.stdout if asked else sys.stderr)
        return 0 if asked else 2
    base, head = argv
    plain = ["--no-renames", "--no-color", "--no-ext-diff"]
    cached = ["--cached", *plain]
    why = refused(cached)
    if why:
        print("The refresh does what a refresh may never do:")
        for w in why[:20]:
            print(f"    {w}")
        return 1
    pr_added, pr_removed = changed_lines(git("diff", *plain, "-U0", base, head))
    added, removed = changed_lines(git("diff", *cached, "-U0"))
    beyond = [f"+{l}" for l in sorted(added - pr_added)] + [f"-{l}" for l in sorted(removed - pr_removed)]
    if not beyond:
        return 0
    print(f"The refresh changes {len(beyond)} line(s) the pull request itself never changed:")
    for l in beyond[:20]:
        print(f"    {l}")
    if len(beyond) > 20:
        print(f"    ... and {len(beyond) - 20} more")
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
