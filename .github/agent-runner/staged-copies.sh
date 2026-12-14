#!/usr/bin/env bash
# staged-copies.sh — the decisions of agent-install-workflows.yml: whether a staged workflow or
# skill is stale, asking @claude to write it again, and moving it into place on a push to main.
#
#   staged-copies.sh check     the pull request's stale check (no token). Reads REPO, PR, BASE_REF;
#                              writes stale= and marker= to GITHUB_OUTPUT and exits 1 when a copy
#                              this pull request writes is stale
#   staged-copies.sh ask       comments once per stale copy, as the owner (GH_TOKEN). Reads REPO,
#                              PR, BASE_REF, STALE, MARKER
#   staged-copies.sh install   on a push to main: moves each staged copy into place and pushes with
#                              GH_TOKEN. Reads REPO, BRANCH, OWNER
#
# Run from the checkout. The workflow runs a copy in RUNNER_TEMP read from the base branch (check,
# ask) or main (install), never the pull request's: an agent may change this file, and the ask and
# the install are given the owner's token. The install checks commits out as it goes, so it must
# not run from the working tree it changes.
# Installed by the Kit's runners/github-actions/bin/install-agent-action; change the template there.
set -euo pipefail

# What a staged copy replaces: a workflow file, or a skill's whole folder.
target() {
  case "$1" in
    .github/staged-skills/*) echo ".claude/skills/$(basename "$1")" ;;
    *) echo ".github/workflows/$(basename "$1")" ;;
  esac
}

check() {
  # Only the copies this pull request writes: a stale copy already on the base branch is
  # the install's issue to fix, not every open pull request's. A staged skill is its whole
  # folder, one copy however many of its files changed.
  local staged
  mapfile -t staged < <(git diff --name-only --diff-filter=d "origin/${BASE_REF}...HEAD" -- \
    ':(glob).github/staged-workflows/*.yml' ':(glob).github/staged-workflows/*.yaml' \
    ':(glob).github/staged-skills/*/**' \
    | sed -E 's#^(\.github/staged-skills/[^/]+)/.*#\1#' | sort -u)
  [[ ${#staged[@]} -gt 0 ]] || { echo "nothing staged by this pull request"; exit 0; }
  # Stale: what the copy replaces (the workflow, or the skill's folder) changed on the base
  # branch after the commit that last wrote the staged copy could see it. That commit, not
  # the branch's newest: a later merge of main brings the change into the branch without
  # anyone writing the copy again.
  local stale=() marks="" f name written seen was
  for f in "${staged[@]}"; do
    name=$(basename "$f")
    written=$(git log -1 --format=%H HEAD -- "$f")
    seen=$(git merge-base "$written" "origin/${BASE_REF}")
    if ! git diff --quiet "$seen" "origin/${BASE_REF}" -- "$(target "$f")"; then
      stale+=("$name"); marks+="$name@$written "
    fi
  done
  if [[ ${#stale[@]} -eq 0 ]]; then
    echo "staged and current: ${staged[*]}"; exit 0
  fi
  was=$(printf '`%s`, ' "${stale[@]}"); was=${was%, }
  echo "::error::${was} changed on ${BASE_REF} after the staged copy was written; merging would install a copy that undoes that change"
  # One request per stale copy: a push that leaves it stale does not ask again.
  { echo "stale=${was}"; echo "marker=<!-- stale-staged: ${marks% } -->"; } >> "$GITHUB_OUTPUT"
  exit 1
}

ask() {
  if [[ -z "${GH_TOKEN:-}" ]]; then
    echo "::warning::the WORKFLOW_INSTALL_TOKEN secret is not set, so @claude is not asked"
  elif ! gh pr view "$PR" --repo "$REPO" --json comments --jq '.comments[].body' | grep -qF -- "$MARKER"; then
    gh pr comment "$PR" --repo "$REPO" --body "${MARKER}
Stale: ${STALE} changed on \`${BASE_REF}\` after the staged copy was written. The staged copy is the whole file or skill folder, so installing it would undo that change, and the merge would refuse to install it.

@claude Merge \`${BASE_REF}\` into this branch. Then write each staged copy named above again: start from \`${BASE_REF}\`'s copy of what it replaces (a workflow: the file of the same name in \`.github/workflows/\`; a skill: the folder of the same name in \`.claude/skills/\`) and make this pull request's change to it. Say in your reply what you carried over.

Owner: when that is pushed, read the staged copy in the diff again, then merge."
  fi
}

# Each staged copy: a workflow file, or a skill's whole folder.
list_staged() {
  staged=(.github/staged-workflows/*.yml .github/staged-workflows/*.yaml)
  local d; for d in .github/staged-skills/*/; do staged+=("${d%/}"); done
}

install() {
  shopt -s nullglob
  local staged
  list_staged
  # The install's own push lands here, with nothing staged.
  [[ ${#staged[@]} -gt 0 ]] || { echo "nothing staged on ${BRANCH}: nothing to install"; exit 0; }
  [[ -n "${GH_TOKEN:-}" ]] || { echo "::error::the WORKFLOW_INSTALL_TOKEN secret is not set"; exit 1; }
  local url="https://x-access-token:${GH_TOKEN}@github.com/${REPO}.git"
  local attempt head stale from f name landed written pr parent seen was prs title open names to list
  for attempt in 1 2 3; do
    git fetch -q "$url" "+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}"
    head=$(git rev-parse "origin/${BRANCH}")
    git checkout -q --detach "$head"
    list_staged
    [[ ${#staged[@]} -gt 0 ]] || { echo "nothing staged on ${BRANCH}: nothing to install"; exit 0; }

    # Stale: what the copy replaces changed after the commit that last wrote the copy
    # could see it. That commit is on the pull request that brought the copy in (a squash merge
    # leaves only its own commit on main); with no pull request, the commit on main.
    # A failed lookup stops the install: guessing would compare against the wrong commit
    # and install a stale copy.
    stale=(); from=()
    for f in "${staged[@]}"; do
      name=$(basename "$f")
      landed=$(git log -1 --format=%H "$head" -- "$f")
      written=$landed
      if ! pr=$(gh api "repos/${REPO}/commits/${landed}/pulls" \
          --jq "[.[] | select(.merged_at != null and .base.ref == \"${BRANCH}\") | .number][0] // empty"); then
        echo "::error::Not installed: could not look up the pull request that brought $f in (commit $landed)."
        exit 1
      fi
      if [[ -n "$pr" ]]; then
        git fetch -q "$url" "+refs/pull/${pr}/head:refs/staged-from/${pr}" \
          || { echo "::error::Not installed: could not fetch pull request #${pr}'s head to see when $f was written."; exit 1; }
        written=$(git log -1 --format=%H "refs/staged-from/${pr}" -- "$f")
        written=${written:-$landed}
        from+=("#$pr")
      fi
      parent=$(git rev-parse -q --verify "${landed}^1" || echo "$landed")
      seen=$(git merge-base "$written" "$parent")
      git diff --quiet "$seen" "$head" -- "$(target "$f")" || stale+=("$name")
    done
    if [[ ${#stale[@]} -gt 0 ]]; then
      was=$(printf '`%s`, ' "${stale[@]}"); was=${was%, }
      prs=$(printf '%s\n' "${from[@]+"${from[@]}"}" | sort -u | paste -sd, - | sed 's/,/, /g')
      echo "::error::Not installed: ${was} changed on ${BRANCH} after the staged copy was written. Installing it would undo that change."
      title="Write the stale staged copies again: ${was}"
      # One issue per set of stale copies: another copy going stale gets its own.
      open=$(TITLE="$title" gh issue list --repo "$REPO" --state open --search "\"Write the stale staged copies again\" in:title" \
        --json number,title --jq '[.[] | select(.title == env.TITLE) | .number][0] // empty' || true)
      if [[ -n "$open" ]]; then
        echo "already filed: #$open"
      else
        gh issue create --repo "$REPO" --label ready-for-agent --title "$title" --body "## What to build

${was} changed on \`${BRANCH}\` after its staged copy under \`.github/staged-workflows/\` or \`.github/staged-skills/\` was written${prs:+ (in ${prs})}. The staged copy is the whole workflow or skill, so installing it would undo that change: agent-install-workflows.yml installed nothing, and fails on every push to \`${BRANCH}\` until this is done.

Write each staged copy named above again, in a new pull request: start from \`${BRANCH}\`'s copy of what it replaces (a workflow: the file of the same name in \`.github/workflows/\`; a skill: the folder of the same name in \`.claude/skills/\`) and make the staged copy's change to it. Say in the pull request what you carried over. Its merge installs it.

## Acceptance criteria

- [ ] Each named staged copy is \`${BRANCH}\`'s workflow or skill with the staged change made to it
- [ ] The pull request's \`stale\` check passes"
      fi
      exit 1
    fi

    # A workflow replaces the file of its name; a skill replaces its whole folder, so a
    # file the corrected skill dropped goes too.
    names=()
    for f in "${staged[@]}"; do
      to=$(target "$f")
      # git rm also removes the folders it empties, so the parent is made after it.
      if [[ "$f" == .github/staged-skills/* ]]; then git rm -r -q --ignore-unmatch -- "$to"; fi
      mkdir -p "$(dirname "$to")"
      git mv -f "$f" "$to"
      names+=("$(basename "$f")")
    done
    list=$(printf '%s, ' "${names[@]}"); list=${list%, }
    git -c user.name="$OWNER" -c user.email="$OWNER@users.noreply.github.com" \
      commit -q -m "ci: install the staged copies ($list)"
    if git push -q "$url" "HEAD:refs/heads/${BRANCH}"; then
      echo "list=$list" >> "$GITHUB_OUTPUT"
      echo "Installed into \`.github/workflows/\` and \`.claude/skills/\`: $list" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
      exit 0
    fi
    echo "The push was refused (attempt $attempt): ${BRANCH} moved. Starting again from its newest commit."
  done
  echo "::error::Not installed: the push to ${BRANCH} was refused three times (this log says why)."
  exit 1
}

case "${1:-}" in
  check|ask|install) "$1" ;;
  *) echo "usage: staged-copies.sh check|ask|install" >&2; exit 2 ;;
esac
