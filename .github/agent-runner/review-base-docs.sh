#!/usr/bin/env bash
# review-base-docs.sh — the review runs with the base branch's copies of the instruction files
# the pull request changes, and gets the branch's back after.
#
#   bash "$RUNNER_TEMP/review-base-docs.sh" use|restore     in the checkout, with BASE and RUNNER_TEMP set
#
# Claude Code takes its instructions from the checkout, so a pull request could tell its
# reviewer to find nothing. Its instruction files, in any folder: AGENTS.md, CLAUDE.md,
# CLAUDE.local.md, everything under .claude/ (rules, skills that could shadow
# code-review, settings.json and its hooks, agents, commands), .mcp.json, and every file
# those Markdown files import with @path (relative to the importing file, followed on
# through what it imports, never inside a code span or fenced block; an indented block
# or an HTML comment still counts, the safe side to err on). Each review runs with
# the base branch's copies of the ones the pull request changes ("use"): written over
# the branch's (or removed, where the base has none), and hidden from git (skip-worktree,
# or info/exclude for one the base has and the branch deleted), so the reviewer's commits
# never carry them. The imports are read from the base branch's copies, the ones the
# review runs with. "restore" puts the branch's copies back. RUNNER_TEMP/base-docs.list
# names them, NUL-separated.
#
# agent-review.yml runs the base branch's copy, which review-rules.sh puts in RUNNER_TEMP, so a
# pull request cannot change the script that reviews it. After a reviewer stops, it runs a copy
# read again into a new folder, so the reviewer cannot rewrite it in RUNNER_TEMP. (The read uses
# the checkout's git, which the reviewer could also change: issue #203.)
# Installed beside the other runner scripts by the Kit's
# runners/github-actions/bin/install-agent-action; change the template there.
# Tested by the Kit's runners/github-actions/bin/test-holds.

set -euo pipefail
list="$RUNNER_TEMP/base-docs.list"
exclude="$(git rev-parse --git-path info/exclude)"
# The path as an info/exclude pattern: glob characters and a trailing space escaped
# (git drops an unescaped one), so "d[1]/AGENTS.md" or ".claude/notes " matches itself
# only and never lets git see the base copy as a change.
exclude_pattern() { printf '/%s\n' "$(printf '%s' "$1" | sed 's/[][*?\\]/\\&/g; s/ $/\\ /')"; }
case "$1" in
  use)
    git fetch -q origin "+refs/heads/$BASE:refs/remotes/origin/$BASE"
    # NUL-delimited: a quoted path ("caf\303\251/CLAUDE.md") would slip past the match.
    python3 - "refs/remotes/origin/$BASE" > "$list" <<'PY'
import os, posixpath, re, subprocess, sys
ref = sys.argv[1]
def git(*args):
    return subprocess.run(["git", *args], check=True, capture_output=True).stdout
def paths(out):
    return [os.fsdecode(p) for p in out.split(b"\0") if p]
instruction = re.compile(r"(^|/)((AGENTS|CLAUDE|CLAUDE\.local)\.md|\.mcp\.json)$|(^|/)\.claude/")
markdown = re.compile(r"(^|/)(AGENTS|CLAUDE|CLAUDE\.local)\.md$|(^|/)\.claude/(rules/.*|CLAUDE)\.md$")
# Files only: a submodule (a gitlink) cannot be shown, nor a file written over its path.
tree = [e.split(b"\t", 1) for e in git("ls-tree", "-r", "-z", ref).split(b"\0") if e]
base = {os.fsdecode(p) for m, p in tree if m.split()[1] == b"blob"}
links = {os.fsdecode(p) for m, p in tree if m.split()[1] == b"commit"}
todo = sorted(p for p in base if markdown.search(p))
imports, read = set(), set(todo)
while todo:
    f = todo.pop()
    text = git("show", f"{ref}:{f}").decode("utf-8", "replace")
    text = re.sub(r"(?ms)^ *(```|~~~).*?^ *\1[^\n]*$", "", text)
    # A code span ends with its line: a stray backtick never hides the imports after it.
    text = re.sub(r"(`+)[^`\n]*?\1", "", text)
    for m in re.finditer(r"(?:^|(?<=\s))@(\S+)", text):
        for name in {m.group(1), m.group(1).rstrip(".,;:!?)]'\"")}:
            if not name or name.startswith(("/", "~")):
                continue
            p = posixpath.normpath(posixpath.join(posixpath.dirname(f), name))
            if p.startswith("../") or p == ".." or p in links:
                continue
            imports.add(p)
            if p in base and p not in read:
                read.add(p); todo.append(p)
changed = paths(git("diff", "-z", "--name-only", "--no-renames", f"{ref}...HEAD"))
for p in changed:
    if instruction.search(p) or p in imports:
        sys.stdout.buffer.write(os.fsencode(p) + b"\0")
PY
    mkdir -p "$(dirname "$exclude")"
    while IFS= read -r -d '' f; do
      if git ls-files --error-unmatch -- "$f" >/dev/null 2>&1; then
        git update-index --skip-worktree -- "$f"
      else
        exclude_pattern "$f" >> "$exclude"
      fi
      if git cat-file -e "refs/remotes/origin/$BASE:$f" 2>/dev/null; then
        mkdir -p "$(dirname "$f")"; git show "refs/remotes/origin/$BASE:$f" > "$f"
      else
        rm -f "$f"
      fi
      echo "Reviewing with the base branch's $f"
    done < "$list"
    ;;
  restore)
    [[ -f "$list" ]] || exit 0
    while IFS= read -r -d '' f; do
      git update-index --no-skip-worktree -- "$f" 2>/dev/null || true
      git checkout -q HEAD -- "$f" 2>/dev/null || rm -f "$f"
      if [[ -f "$exclude" ]]; then
        grep -vxF -- "$(exclude_pattern "$f")" "$exclude" > "$exclude.tmp" || true; mv "$exclude.tmp" "$exclude"
      fi
    done < "$list"
    rm -f "$list"
    ;;
esac
