#!/usr/bin/env bash
# review-base-docs.sh — the review runs with the base branch's copies of the instruction files
# the pull request changes, and gets the branch's back after.
#
#   bash "$RUNNER_TEMP/review-base-docs.sh" use|restore     in the checkout, with REPO, PR, BASE
#                                                           and RUNNER_TEMP set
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
# read again from GitHub's API into a new folder, so the reviewer cannot change it either.
# What it swaps in comes from GitHub's API too, never the checkout's git, which a reviewer that
# ran there can change (a remote URL, a url.*.insteadOf, a refs/replace object): the base
# branch's tree and files (git/trees, git/blobs) and the pull request's changed files. A tree
# GitHub cuts short, a pull request with more files than GitHub lists (3000), a pull request
# whose head is no longer the checked-out commit, or a failed read fails the step, and nothing is reviewed with the branch's instruction files. Its Python runs
# isolated (-I) outside the checkout, so a pull request's own module never loads in its place.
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
    store="$RUNNER_TEMP/base-docs.copies"; rm -rf "$store"; mkdir -p "$store"
    python_outside_the_checkout() { (cd "$RUNNER_TEMP" && python3 -I - "$@"); }
    python_outside_the_checkout "$REPO" "$BASE" "$PR" "$store" "$(git rev-parse HEAD)" > "$list" <<'PY'
import base64, json, os, posixpath, re, subprocess, sys
from urllib.parse import quote
repo, branch, pr, store, checked_out = sys.argv[1:]
GITHUB_PULL_FILES_LIMIT = 3000
def api(*args):
    return subprocess.run(["gh", "api", *args], check=True, capture_output=True, text=True).stdout
def read(path):
    return json.loads(api(path))
instruction = re.compile(r"(^|/)((AGENTS|CLAUDE|CLAUDE\.local)\.md|\.mcp\.json)$|(^|/)\.claude/")
markdown = re.compile(r"(^|/)(AGENTS|CLAUDE|CLAUDE\.local)\.md$|(^|/)\.claude/(rules/.*|CLAUDE)\.md$")
commit = read(f"repos/{repo}/git/ref/heads/{quote(branch, safe='/')}")["object"]["sha"]
tree = read(f"repos/{repo}/git/trees/{read(f'repos/{repo}/git/commits/{commit}')['tree']['sha']}?recursive=1")
if tree.get("truncated"):
    sys.exit(f"base-docs: GitHub cut {branch}'s tree short, so its instruction files cannot all be read")
# Files only: a submodule (a gitlink) has no content, nor may a file be written over its path.
base = {e["path"]: e["sha"] for e in tree["tree"] if e["type"] == "blob"}
links = {e["path"] for e in tree["tree"] if e["type"] == "commit"}
blobs = {}
def blob(p):
    if p not in blobs:
        blobs[p] = base64.b64decode(read(f"repos/{repo}/git/blobs/{base[p]}")["content"])
    return blobs[p]
todo = sorted(p for p in base if markdown.search(p))
imports, seen = set(), set(todo)
while todo:
    f = todo.pop()
    text = blob(f).decode("utf-8", "replace")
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
            if p in base and p not in seen:
                seen.add(p); todo.append(p)
files = [json.loads(line) for line in api(f"repos/{repo}/pulls/{pr}/files?per_page=100", "--paginate",
                                          "--jq", ".[] | [.filename, .previous_filename] | @json").splitlines() if line]
if len(files) >= GITHUB_PULL_FILES_LIMIT:
    sys.exit(f"base-docs: GitHub lists at most {GITHUB_PULL_FILES_LIMIT} files of a pull request, and #{pr} has {len(files)}")
listed_head = api(f"repos/{repo}/pulls/{pr}", "--jq", ".head.sha").strip()
if listed_head != checked_out:
    sys.exit(f"base-docs: GitHub listed #{pr}'s files at {listed_head}, not the checked-out {checked_out}")
swapped = sorted({p for names in files for p in names if p and (instruction.search(p) or p in imports)})
for p in swapped:
    if p in base:
        os.makedirs(os.path.dirname(os.path.join(store, p)), exist_ok=True)
        with open(os.path.join(store, p), "wb") as out:
            out.write(blob(p))
sys.stdout.buffer.write(b"".join(os.fsencode(p) + b"\0" for p in swapped))
PY
    mkdir -p "$(dirname "$exclude")"
    while IFS= read -r -d '' f; do
      if git ls-files --error-unmatch -- "$f" >/dev/null 2>&1; then
        git update-index --skip-worktree -- "$f"
      else
        exclude_pattern "$f" >> "$exclude"
      fi
      if [[ -f "$store/$f" ]]; then
        rm -f "$f"; mkdir -p "$(dirname "$f")"; cat "$store/$f" > "$f"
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
