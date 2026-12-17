#!/usr/bin/env bash
# review-hold.sh — the hold rules: whether a clean review may turn on auto-merge. Prints the
# reason auto-merge must wait, or nothing. The decision before the agent (review-start.sh) and
# the check after it (review-enforce.sh) run this same file.
#
#   bash "$RUNNER_TEMP/review-hold.sh"
#   bash "$REVIEW_SCRIPTS/review-hold.sh" plan   the plan job: Terraform plans only, no holds
#
# Reads PR, REPO, BASE, HEAD_REF, AUTOMERGE, AUTOMERGE_RULE_FROM, HOLD_PATHS, TF_ROOTS, and in the merge job TF_PLANS
# and PLANNED_HEAD. Writes into HOLD_DIR, a folder its caller made with mktemp -d (one of its own
# when none is given): rule.txt (the rule that decided), rule-hold.txt (that rule's hold, if any)
# and every file it reads back (the diff, the staged and installed workflows, the plans).
#
# agent-review.yml runs the base branch's copy, which review-rules.sh puts in RUNNER_TEMP, so a
# pull request cannot change the script that reviews it. The files it compares and the diff
# come from GitHub's API, never from the checkout's git. What it still reads through git: the
# published called workflows that holds.py compares with the Kit's sources (holds.py --base,
# main's remote-tracking ref). What it still reads from the checkout: those called workflow
# sources (a change to one holds anyway, as a change to the review's rules).
# Installed beside the other runner scripts by the Kit's
# runners/github-actions/bin/install-agent-action; change the template there.
# Tested by the Kit's runners/github-actions/bin/test-holds.

set -euo pipefail
# The folder this copy was read into: its sibling scripts and holds.py are the ones read with it.
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
w=${HOLD_DIR:-$(mktemp -d "$RUNNER_TEMP/hold.XXXXXX")}
mkdir -p "$w"
# gh_file <branch> <path> <file>: writes GitHub's copy of the path on that branch to the file.
# Returns 2 when the branch has no such file (404), 1 when it could not be read.
gh_file() {
  local err
  err=$(gh api -H "Accept: application/vnd.github.raw" \
    "repos/$REPO/contents/$(jq -rn --arg p "$2" '$p | split("/") | map(@uri) | join("/")')?ref=$(jq -rn --arg r "refs/heads/$1" '$r | @uri')" \
    2>&1 >"$3") && return 0
  [[ "$err" == *"HTTP 404"* ]] && return 2 || return 1
}
# A grep that finds nothing (status 1) is an answer; one that fails (status 2: a bad
# pattern, a missing file) is not. Never `|| true` where nothing found means nothing to
# hold: a failure would read as nothing to hold, and the change would merge unchecked.
found() { grep "$@" || (( $? == 1 )); }
# The folder of each file in $2 matching the pattern $1, "." for one at the top: the
# Terraform roots it touches. Plain awk, the same under GNU and BSD tools (GNU sed's
# `t; s#…#` is refused by macOS's sed, the Kit's issue #195).
tf_dirs_of() { found -E "$1" <<<"$2" | awk '{ if (!sub(/\/[^\/]*$/, "")) $0 = "."; print }' | sort -u; }
# Terraform: plan each root the pull request changes and read the plan JSON, not the
# author's description of it. A root that cannot plan holds. The providers and the plan
# file stay in the runner's temp folder, out of the checkout; the JSON keeps only each change's address, mode, type and actions
# (a plan holds secrets in plain text, and the plan job uploads the JSON), and a lock file init wrote is removed again.
# A root is planned when the pull request changes Terraform in it; every root is planned
# when it changes a module (under modules/), which any root may use.
plan_roots() {
  local files=$1 p=$2 tf_dirs modules=false root name out lock kept now
  mkdir -p "$p"
  tf_dirs=$(tf_dirs_of '\.(tf|tfvars|tfvars\.json)$|(^|/)\.terraform\.lock\.hcl$' "$files") || return 1
  tf_file_dirs=$(tf_dirs_of '\.tf$' "$files") || return 1
  grep -qE '(^|/)modules(/|$)' <<<"$tf_dirs" && modules=true
  if [[ -n "${TF_PLANS:-}" ]]; then
    now=$(gh pr view "$PR" --repo "$REPO" --json headRefOid --jq .headRefOid 2>/dev/null) || now=""
  fi
  for root in ${TF_ROOTS:-}; do
    [[ "$modules" == true ]] || grep -qxF "$root" <<<"$tf_dirs" || continue
    name=${root//\//_}; [[ "$root" != . ]] || name=top
    out="$p/$name"; lock="$root/.terraform.lock.hcl"
    if [[ -n "${TF_PLANS:-}" ]]; then
      if [[ -n "$now" && "$now" == "${PLANNED_HEAD:-}" && -f "$TF_PLANS/$name.json" && ! -L "$TF_PLANS/$name.json" ]]; then
        cp "$TF_PLANS/$name.json" "$out.json"
      else : > "$out.failed"; fi
      continue
    fi
    # init may write or rewrite the lock file: it goes back as it was after the plan.
    kept="$w/lock-$name.hcl"; [[ ! -e "$lock" ]] || cp "$lock" "$kept"
    tf() { TF_DATA_DIR="$w/tf/$name" terraform -chdir="$root" "$@"; }
    if command -v terraform >/dev/null \
      && tf init -input=false -lock=false >"$out.log" 2>&1 \
      && tf plan -input=false -lock=false -out="$out.tfplan" >>"$out.log" 2>&1 \
      && tf show -json "$out.tfplan" 2>>"$out.log" \
        | jq -c '{resource_changes: [.resource_changes[]? | {address, mode, type, change: {actions: .change.actions}}]}' > "$out.json"; then :
    else rm -f "$out.json"; : > "$out.failed"; fi
    if [[ -e "$kept" ]]; then cp "$kept" "$lock"; else rm -f "$lock"; fi
  done
}
if [[ "${1:-}" == plan ]]; then
  plan_files=$(gh api --paginate "repos/$REPO/pulls/$PR/files" --jq '.[].filename')
  plan_roots "$plan_files" "$RUNNER_TEMP/plans"
  exit
fi
# Which rule decides (.github/agent-runner/automerge-rule.sh): the old AGENT_AUTOMERGE until
# the app's Verification setup (its verify skill's Doctor) first passes here, then that setup.
# Its first line names the rule, for the summary; its second is the hold, if any. It runs the
# base branch's copy, so a pull request cannot rewrite or delete the rule that decides its own
# merge (ADR 0006). A base with no copy yet (a 404) keeps the old rule; a copy GitHub could
# not serve (a 500, a rate limit) holds, or a failed read would fall back to the old rule.
rule=$w/automerge-rule.sh
rc=0
if [[ "${AUTOMERGE_RULE_FROM:-}" == kit ]]; then cp "$here/automerge-rule.sh" "$rule"
else gh_file "$BASE" .github/agent-runner/automerge-rule.sh "$rule" || rc=$?; fi
if (( rc == 0 )); then
  decided=$(bash "$rule")
elif (( rc == 2 )); then
  decided="old rule: $BASE has no .github/agent-runner/automerge-rule.sh"$'\n'
  [[ "$AUTOMERGE" == true ]] || decided+="this repository has not opted in to auto-merge"
else
  decided="unknown: $BASE's .github/agent-runner/automerge-rule.sh could not be read"$'\n'
  decided+="$BASE's auto-merge rule could not be read, so it is not known whether it may merge"
fi
sed -n 1p <<<"$decided" > "$w/rule.txt"
automerge_hold=$(sed -n 2p <<<"$decided")
printf '%s\n' "$automerge_hold" > "$w/rule-hold.txt"
[[ -z "$automerge_hold" ]] || { echo "$automerge_hold"; exit 0; }
labels=$(gh pr view "$PR" --repo "$REPO" --json labels --jq '.labels[].name') \
  || { echo "its labels could not be read"; exit 0; }
! grep -qxF needs-owner <<<"$labels" || { echo "it carries needs-owner"; exit 0; }
! grep -qxF one-way-door <<<"$labels" || { echo "it carries one-way-door"; exit 0; }
# Every file, paged (GitHub lists up to 3000): `gh pr view --json files` stops at 100, and
# a large pull request's held files past that would get through.
files=$(gh api --paginate "repos/$REPO/pulls/$PR/files" --jq '.[].filename')
# All of grep's output is read (no head): head closing early would kill grep with SIGPIPE.
held=$(found -E "$HOLD_PATHS" <<<"$files" | awk 'NR <= 5') \
  || { echo "its held paths could not be checked, so nothing checked what it changes"; exit 0; }
[[ -z "$held" ]] || { echo "it changes $(echo "$held" | paste -sd, - | sed 's/,/, /g')"; exit 0; }
# Staged workflows (the Kit's issue #139): the policy (holds.py staged-workflow, from the base
# branch) stands in for the owner's read. Each staged file on the branch is read against the
# copy it replaces on the base branch: no new secret, no wider permissions, no risky trigger,
# every action pinned, no agent workflow. A file it cannot read holds.
staged=$(found -E '^\.github/staged-workflows/' <<<"$files")
if [[ -n "$staged" ]]; then
  policy=""; i=0
  while IFS= read -r f; do
    name=${f##*/}; i=$((i + 1)); staged_file=$w/staged-$i.yml
    # A staged file the branch deleted installs nothing: GitHub has no such file on the branch.
    rc=0; gh_file "$HEAD_REF" "$f" "$staged_file" || rc=$?
    (( rc != 2 )) || continue
    (( rc == 0 )) || { policy+="its staged workflows could not be read, so the policy could not decide"$'\n'; break; }
    if [[ ! "$name" =~ \.ya?ml$ ]]; then policy+="it stages $f, which is not a workflow file"$'\n'; continue; fi
    installed=$w/installed-$i.yml; rc=0; gh_file "$BASE" ".github/workflows/$name" "$installed" || rc=$?
    (( rc != 2 )) || installed=""
    (( rc == 0 || rc == 2 )) || { policy+="its staged workflows could not be read, so the policy could not decide"$'\n'; break; }
    policy+=$(python3 "$here/holds.py" staged-workflow --name "$name" --staged "$staged_file" --installed "$installed" 2>/dev/null \
      || echo "the staged-workflow policy could not run on $name")$'\n'
  done <<<"$staged"
  policy=$(found . <<<"$policy" | awk 'NR <= 3' | paste -sd ';' - | sed 's/;/; /g') \
    || { echo "the staged-workflow policy's findings could not be read"; exit 0; }
  [[ -z "$policy" ]] || { echo "$policy"; exit 0; }
fi
# What the diff itself does (holds.py, from the base branch): destructive migrations,
# Terraform plans that destroy or replace stateful resources, loosened checks.
# GitHub's diff only, never the checkout's git, which is the reviewer's to rewrite: a pull
# request too large for `gh pr diff` gets the compare API's, and a diff GitHub cannot serve holds.
if ! gh pr diff "$PR" --repo "$REPO" > "$w/pr.diff" 2>/dev/null; then
  gh api -H "Accept: application/vnd.github.diff" \
    "repos/$REPO/compare/$(jq -rn --arg b "$BASE" --arg h "$HEAD_REF" '"\($b | @uri)...\($h | @uri)"')" > "$w/pr.diff" 2>/dev/null \
    || { echo "its diff could not be read from GitHub, so nothing checked it"; exit 0; }
fi
# Roots that cannot be worked out hold: an empty list would plan nothing and hold nothing.
no_roots="its Terraform roots could not be worked out, so nothing planned what it changes"
plan_roots "$files" "$w/plans" || { echo "$no_roots"; exit 0; }
# Terraform in a folder that is neither a root the installer found (a root added since)
# nor a module is never planned, so it holds as a plan that could not run. So does a
# module change in an app with no root to plan it.
while IFS= read -r d; do
  [[ -n "$d" ]] || continue
  if [[ "$d" =~ (^|/)modules(/|$) ]]; then [[ -n "${TF_ROOTS// /}" ]] && continue
  else grep -qxF "$d" <<<"$(tr ' ' '\n' <<<"${TF_ROOTS:-}")" && continue; fi
  : > "$w/plans/${d//\//_}.failed"
done <<<"$tf_file_dirs"
reason=$(python3 "$here/holds.py" check --diff "$w/pr.diff" --plans "$w/plans" --base "refs/remotes/origin/$BASE" | awk 'NR <= 3' | paste -sd ';' - | sed 's/;/; /g') \
  || { echo "its hold rules could not run"; exit 0; }
[[ -z "$reason" ]] || { echo "$reason"; exit 0; }
