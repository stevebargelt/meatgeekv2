#!/usr/bin/env bash
#
# tf-plan-destroy-guard.sh: the fail-closed destructive-change gate.
#
# Runs on the saved plan before every unattended dev apply. The rule and why
# (docs/adr/0018-destroys-need-an-exact-set-of-reviewed-change-tokens.md):
#
#   Protected changes: `delete` (a replace deletes too), `forget` (a
#   `removed { destroy = false }` leaves the resource running and unmanaged
#   while every other gate stays green), and any verb outside the modeled set
#   (no-op, create, read, update, delete, forget). One forget is exempt: a
#   custody transfer, where the same plan imports the same ARM object into
#   another address (see section 3).
#
#   A protected change passes only when TF_DESTROY_GUARD_AUTHORIZED_CHANGES is
#   exactly the plan's set of tokens, comma- or space-separated:
#       <action>:<address>[#deposed=<key>]
#   e.g.  delete:module.native_otlp.azurerm_container_app.collector
#         forget:module.cosmos_db.azurerm_cosmosdb_account.main
#         delete:azurerm_linux_function_app.main#deposed=a1b2c3d4
#   A superset, subset or different set of the same size fails. A count, a bare
#   address and wildcards are refused. The gate prints the token list for the
#   plan it read. An unmodeled verb cannot be authorized at all (section 3b).
#
#   The set comes from one of two sources, never both (both set is exit 1):
#     TF_DESTROY_GUARD_AUTHORIZED_CHANGES       infra-apply-dev.yml's recovery
#                                               dispatch input.
#     TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE  the committed
#       apps/infrastructure/destroy-authorization.txt, passed on the automatic
#       path only for the commit that changed its tokens
#       (committed-destroy-authorization.sh). Lines starting with '#' are
#       comments; the rest is tokens, as in the variable. A missing file or one
#       naming no tokens is exit 1.
#
# Exit codes:
#   0  inspected; nothing protected, or exactly the authorized set.
#   1  blocked: a verdict about a readable plan, or a malformed authorization.
#   2  could not inspect: no jq, unreadable or invalid input, not a plan, or an
#      entry this gate does not understand.
#   Exit 2 comes before the verdict, so no override can clear it; anything that
#   is a judgement about a readable plan must be exit 1, or it wedges the loop.
#
# Prints structural tokens only, never resource values
# (tf-plan-secret-inspection.sh inspects values).
#
# Portability: plain POSIX sh, identical under macOS bash 3.2, bash 5 and dash.
# run-destroy-guard-fixtures.sh runs every fixture under bash and dash.
#
# Usage:
#   tf-plan-destroy-guard.sh <plan.json>     # a `terraform show -json` doc
#   tf-plan-destroy-guard.sh <tfplan>        # a plan binary (needs terraform)
#   terraform show -json tfplan | tf-plan-destroy-guard.sh -    # via stdin
#   tf-plan-destroy-guard.sh --json <file>   # force JSON interpretation
#
#   TF_DESTROY_GUARD_AUTHORIZED_CHANGES='delete:module.native_otlp.azurerm_container_app.collector,delete:module.native_otlp.azapi_resource.otlp_dcr' \
#     tf-plan-destroy-guard.sh tfplan.bin
set -u
# pipefail only where the shell has it (dash does not); every pipeline starts
# with printf, so correctness does not depend on it.
if (set -o pipefail) 2>/dev/null; then set -o pipefail; fi

# die() means "could not inspect" (exit 2), never a verdict.
die() { echo "tf-plan-destroy-guard: FATAL: $*" >&2; exit 2; }   # uninspectable

command -v jq >/dev/null 2>&1 || die "jq is required but not on PATH"

# --- 1. Load the plan JSON --------------------------------------------------
force_json=0
if [ "${1:-}" = "--json" ]; then
  force_json=1
  shift
fi

SRC=""
if [ -z "${1:-}" ] || [ "${1:-}" = "-" ]; then SRC="stdin"; else SRC="${1}"; fi

read_input() {
  arg="${1:-}"
  if [ -z "${arg}" ] || [ "${arg}" = "-" ]; then
    cat
    return
  fi
  [ -f "${arg}" ] || die "input not found: ${arg}"
  # A JSON file (or --json) is used as is; anything else is rendered by terraform.
  if [ "${force_json}" -eq 1 ] || jq -e . "${arg}" >/dev/null 2>&1; then
    cat "${arg}"
    return
  fi
  command -v terraform >/dev/null 2>&1 || \
    die "input '${arg}' is not JSON and terraform is not on PATH to render it"
  terraform show -json "${arg}" 2>/dev/null || \
    die "terraform show -json failed on plan binary: ${arg}"
}

# read_input's die() exits its subshell; stop here with one fatal.
if ! JSON="$(read_input "${1:-}")"; then
  exit 2
fi
[ -n "${JSON}" ] || die "no plan input (empty ${SRC})"
printf '%s\n' "${JSON}" | jq -e . >/dev/null 2>&1 || die "input is not valid JSON (${SRC})"

# --- 2. Fail-closed STRUCTURAL validation -----------------------------------
# Valid JSON is not enough: require an object with format_version and a
# resource_changes array. An empty array is a no-op plan and passes; a missing
# one (a state document) fails.
top_type="$(printf '%s\n' "${JSON}" | jq -r 'type' 2>/dev/null || true)"
[ "${top_type}" = "object" ] || \
  die "cannot inspect: top-level is '${top_type:-unknown}', expected a 'terraform show -json' plan object (${SRC})"

has_shape="$(printf '%s\n' "${JSON}" | jq -r '
  (has("format_version")) and ((.resource_changes | type) == "array")
' 2>/dev/null || echo "error")"
[ "${has_shape}" = "true" ] || \
  die "cannot inspect: ${SRC} is missing format_version and/or a resource_changes ARRAY — this gate inspects a terraform PLAN document (a STATE document cannot express destroys); refusing to report PASS on a document it did not walk"

# Every entry must carry an address and action list this gate understands, or
# it has not been inspected. Newlines and tabs in an address are refused: the
# enumeration is line- and tab-delimited.
bad_entries="$(printf '%s\n' "${JSON}" | jq -r '
  [ .resource_changes[]
    | select(
        ((.address | type) != "string")
        or (.address == "")
        or ((.address | test("[\n\t]")))
        or ((.change | type) != "object")
        or ((.change.actions | type) != "array")
        or ((.change.actions | length) == 0)
        or (([ .change.actions[]
               | select((type != "string") or ((test("^[a-z][a-z-]*$")) | not)) ] | length) > 0)
        or ((.deposed != null)
            and (((.deposed | type) != "string")
                 or ((.deposed | test("^[A-Za-z0-9_-]+$")) | not)))
      )
  ] | length
' 2>/dev/null)" || die "cannot inspect: failed to validate resource_changes entries from ${SRC}"
case "${bad_entries}" in
  ''|*[!0-9]*) die "cannot inspect: entry validation did not resolve to a number (${SRC})" ;;
esac
[ "${bad_entries}" -eq 0 ] || \
  die "cannot inspect: ${bad_entries} resource_changes entr(ies) in ${SRC} lack a usable address / action list / deposed key — this gate refuses to report on a change set it could not fully classify"

# --- 3. Enumerate the PROTECTED changes -------------------------------------
# Token: <action>:<address>[#deposed=<key>]. Verb precedence:
# delete > forget > any unrecognized verb (protected under its own name, and
# unauthorizable, section 3b). A jq failure exits 2.
#
# Custody transfer, the one exempt forget: Terraform moves an object from one
# resource type to another and keeps managing it. All must hold:
#   * the entry's actions are exactly ["forget"], not a deposed object;
#   * its prior state has a non-empty `id`;
#   * exactly one entry imports that id, with only no-op/update actions;
#   * exactly one forget carries that id, at a different address.
# Ids compare case-insensitively with any query string stripped. Matches are
# printed under the counts.
JQ_PRELUDE='
  def benign: {"no-op": true, "create": true, "read": true, "update": true};
  def pverb($a):
    if ($a | index("delete")) then "delete"
    elif ($a | index("forget")) then "forget"
    else ([ $a[] | select(benign[.] != true) ] | first)
    end;
  def nid: if type == "string" then (ascii_downcase | sub("[?].*$"; "")) else "" end;
  . as $doc
  | [ $doc.resource_changes[]
      | select((.change.importing.id? | type) == "string")
      | select([ .change.actions[] | select(. != "no-op" and . != "update") ] | length == 0)
      | { addr: .address, id: (.change.importing.id | nid) }
      | select(.id != "") ] as $imports
  | [ $doc.resource_changes[]
      | select(.change.actions == ["forget"])
      | (.change.before.id? | nid) ] as $forgets
  | def transfer_to($e):
      ( if ($e.change.actions == ["forget"]) and ($e.deposed == null)
        then ($e.change.before.id? | nid) else "" end ) as $fid
      | if $fid == "" then null
        else ([ $imports[] | select(.id == $fid) ]) as $m
          | if ($m | length) == 1
               and ([ $forgets[] | select(. == $fid) ] | length) == 1
               and $m[0].addr != $e.address
            then $m[0].addr else null end
        end;
'

JQ_PROTECTED="${JQ_PRELUDE}"'
  $doc.resource_changes[]
  | (.change.actions) as $a
  | (if transfer_to(.) == null then pverb($a) else null end) as $v
  | select($v != null)
  | ((.deposed // "")) as $d
  | (if $d == "" then "" else "#deposed=" + $d end) as $dsuf
'

PROTECTED_ROWS="$(printf '%s\n' "${JSON}" | jq -r "${JQ_PROTECTED}"'
  | "\($v):\(.address)\($dsuf)\t[\($a | join(","))]"
' 2>/dev/null)" || die "cannot inspect: failed to enumerate resource_changes from ${SRC}"

if [ -z "${PROTECTED_ROWS}" ]; then
  protected_count=0
else
  protected_count="$(printf '%s\n' "${PROTECTED_ROWS}" | grep -c '^' 2>/dev/null || true)"
fi
case "${protected_count}" in
  ''|*[!0-9]*) die "cannot inspect: protected-change count did not resolve to a number (${SRC})" ;;
esac

# The token set comes straight from jq. jq and sort are separate statements:
# piped, dash (no pipefail) would hide a jq failure behind sort's exit 0.
ACTUAL_TOKENS="$(printf '%s\n' "${JSON}" | jq -r "${JQ_PROTECTED}"'
  | "\($v):\(.address)\($dsuf)"
' 2>/dev/null)" || die "cannot inspect: failed to enumerate protected-change tokens from ${SRC}"

ACTUAL_SET="$(printf '%s\n' "${ACTUAL_TOKENS}" | sed '/^[[:space:]]*$/d' | sort -u)"

# (action, address, deposed key) is unique per entry, so the de-duplicated set
# must have as many members as there are protected rows.
if [ -z "${ACTUAL_SET}" ]; then
  actual_set_size=0
else
  actual_set_size="$(printf '%s\n' "${ACTUAL_SET}" | grep -c '^' 2>/dev/null || true)"
fi
[ "${actual_set_size}" = "${protected_count}" ] || \
  die "cannot inspect: protected rows (${protected_count}) and protected tokens (${actual_set_size}) disagree for ${SRC}"

total_changes="$(printf '%s\n' "${JSON}" | jq -r '
  [.resource_changes[] | select(((.change.actions // []) | index("no-op")) | not)] | length
' 2>/dev/null)" || die "cannot inspect: failed to count planned changes from ${SRC}"

TRANSFER_ROWS="$(printf '%s\n' "${JSON}" | jq -r "${JQ_PRELUDE}"'
  $doc.resource_changes[]
  | (transfer_to(.)) as $to
  | select($to != null)
  | "forget:\(.address) -> import:\($to)"
' 2>/dev/null)" || die "cannot inspect: failed to enumerate custody transfers from ${SRC}"

echo "tf-plan-destroy-guard: inspecting ${SRC}"
echo "  planned changes (excluding no-op): ${total_changes}"
echo "  DESTRUCTIVE / state-orphaning changes: ${protected_count}"
if [ -n "${TRANSFER_ROWS}" ]; then
  echo "  custody transfers (forget + import of the SAME ARM object in this plan — the object stays under Terraform management, so these are not protected):"
  printf '%s\n' "${TRANSFER_ROWS}" | sed 's/^/    → /'
fi

if [ "${protected_count}" -gt 0 ]; then
  echo
  echo "  the following changes are PROTECTED and must be authorized individually:" >&2
  printf '%s\n' "${PROTECTED_ROWS}" | sed 's/^/    ✗ /' >&2
  echo
  echo "  paste-ready authorization set for THIS plan (review every token first):" >&2
  printf '    %s\n' "$(printf '%s\n' "${ACTUAL_SET}" | paste -sd, - 2>/dev/null || printf '%s' "${ACTUAL_SET}" | tr '\n' ',')" >&2
  echo
fi

# A token containing a comma or whitespace cannot be written in the override,
# so it cannot be authorized: that blocks (exit 1).
OLD_IFS="${IFS}"
IFS='
'
set -f
for tok in ${ACTUAL_SET}; do
  [ -n "${tok}" ] || continue
  case "${tok}" in
    *,*|*\ *|*"	"*)
      set +f; IFS="${OLD_IFS}"
      echo "tf-plan-destroy-guard: FAILED — protected change '${tok}' contains a comma or whitespace. DO NOT APPLY." >&2
      echo "  The authorization set is comma/whitespace separated, so this token could never" >&2
      echo "  be handed back as an authorization: there is NO in-band override for it. This" >&2
      echo "  plan must be reviewed and applied by an operator. See" >&2
      echo "  docs/infrastructure/mg23-live-acceptance.md." >&2
      exit 1 ;;
  esac
done
set +f
IFS="${OLD_IFS}"

# --- 3b. UNMODELED ACTION VERBS ARE UNAUTHORIZABLE --------------------------
# A verb outside the modeled set (no-op, create, read, update, delete, forget;
# a replace is the pair delete+create) cannot be authorized, because the gate
# cannot describe what applying it does. Every action on every entry is
# screened, so ["delete","obliterate"] is caught even though `delete:<addr>` won
# precedence. Exit 1, not 2: it is a verdict about a readable plan.
UNMODELED_ROWS="$(printf '%s\n' "${JSON}" | jq -r '
  def modeled: {"no-op": true, "create": true, "read": true,
                "update": true, "delete": true, "forget": true};
  .resource_changes[]
  | select([ .change.actions[] | select(modeled[.] != true) ] | length > 0)
  | "\(.address)\t[\(.change.actions | join(","))]"
' 2>/dev/null)" || die "cannot inspect: failed to screen resource_changes for unmodeled action verbs from ${SRC}"

if [ -n "${UNMODELED_ROWS}" ]; then
  echo "tf-plan-destroy-guard: FAILED — this plan carries action verb(s) this gate has no model of. DO NOT APPLY." >&2
  printf '%s\n' "${UNMODELED_ROWS}" | sed 's/^/    ✗ /' >&2
  echo "  The modeled action vocabulary is: no-op, create, read, update, delete, forget." >&2
  echo "  A verb outside it cannot be classified, so the gate cannot describe what applying" >&2
  echo "  it would do — and it will not present a change for review that it cannot explain." >&2
  echo "  There is therefore NO in-band authorization for it: TF_DESTROY_GUARD_AUTHORIZED_CHANGES" >&2
  echo "  cannot clear this, neither under the unmodeled verb itself nor under a modeled verb" >&2
  echo "  the same entry also carries. This plan must be reviewed and applied by an operator," >&2
  echo "  and this gate taught the new verb first. See docs/infrastructure/mg23-live-acceptance.md." >&2
  exit 1
fi

# --- 4. Verdict -------------------------------------------------------------
AUTHORIZED="${TF_DESTROY_GUARD_AUTHORIZED_CHANGES:-}"
AUTH_FILE="${TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE:-}"
AUTH_SOURCE="TF_DESTROY_GUARD_AUTHORIZED_CHANGES"

# The committed file. Two sources at once would leave nobody sure which set was
# reviewed, so that is refused rather than merged.
if [ -n "${AUTH_FILE}" ]; then
  if [ -n "${AUTHORIZED}" ]; then
    echo "tf-plan-destroy-guard: FAILED — both TF_DESTROY_GUARD_AUTHORIZED_CHANGES and TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE are set. DO NOT APPLY." >&2
    echo "  Authorization comes from the recovery dispatch input OR the committed file, never both." >&2
    exit 1
  fi
  if [ ! -f "${AUTH_FILE}" ] || [ ! -r "${AUTH_FILE}" ]; then
    echo "tf-plan-destroy-guard: FAILED — the authorization file '${AUTH_FILE}' cannot be read. DO NOT APPLY." >&2
    exit 1
  fi
  AUTHORIZED="$(grep -v '^[[:space:]]*#' "${AUTH_FILE}" || true)"
  AUTH_SOURCE="the committed authorization file (${AUTH_FILE})"
  if [ -z "$(printf '%s\n' "${AUTHORIZED}" | tr ',' '\n' | tr -d '[:space:]')" ]; then
    echo "tf-plan-destroy-guard: FAILED — ${AUTH_SOURCE} names no tokens. DO NOT APPLY." >&2
    echo "  A file passed as an authorization must name the exact token set; an empty one is" >&2
    echo "  a malformed instruction, not a request to authorize nothing." >&2
    exit 1
  fi
  echo "tf-plan-destroy-guard: authorization read from ${AUTH_SOURCE}."
fi

# Retired variables are refused, never ignored:
#   TF_DESTROY_GUARD_EXPECTED_DESTROYS    a destroy count.
#   TF_DESTROY_GUARD_AUTHORIZED_DESTROYS  bare addresses (no action).
if [ -n "${TF_DESTROY_GUARD_EXPECTED_DESTROYS:-}" ]; then
  echo "tf-plan-destroy-guard: FAILED — TF_DESTROY_GUARD_EXPECTED_DESTROYS is no longer supported." >&2
  echo "  That variable authorized a destroy COUNT, which a different set of resources" >&2
  echo "  with the same count satisfies just as well. Authorization is now the exact SET" >&2
  echo "  of action-qualified change tokens: set TF_DESTROY_GUARD_AUTHORIZED_CHANGES" >&2
  echo "  instead. DO NOT APPLY." >&2
  exit 1
fi

if [ -n "${TF_DESTROY_GUARD_AUTHORIZED_DESTROYS:-}" ]; then
  echo "tf-plan-destroy-guard: FAILED — TF_DESTROY_GUARD_AUTHORIZED_DESTROYS is no longer supported." >&2
  echo "  That variable authorized bare ADDRESSES, so an approval to DESTROY a resource" >&2
  echo "  also cleared a 'removed { destroy = false }' block that ORPHANS the same address" >&2
  echo "  out of Terraform management instead. Authorization is now action-qualified:" >&2
  echo "  set TF_DESTROY_GUARD_AUTHORIZED_CHANGES to tokens of the form" >&2
  echo "  '<action>:<address>[#deposed=<key>]'. DO NOT APPLY." >&2
  exit 1
fi

if [ -z "${AUTHORIZED}" ]; then
  if [ "${protected_count}" -eq 0 ]; then
    echo "tf-plan-destroy-guard: PASS — this plan destroys nothing and orphans nothing."
    exit 0
  fi
  echo "tf-plan-destroy-guard: FAILED — ${protected_count} protected change(s) and none were authorized. DO NOT APPLY." >&2
  echo "  An automatic apply-on-merge must never destroy dev infrastructure, and must" >&2
  echo "  never drop a resource out of Terraform management, unattended." >&2
  echo "  If these changes ARE intended: review each token above, then either commit" >&2
  echo "  that EXACT TOKEN LIST to apps/infrastructure/destroy-authorization.txt in a" >&2
  echo "  pull request (it authorizes the apply of the merge that changes its tokens, and" >&2
  echo "  nothing after), or re-run the branch-restricted workflow_dispatch RECOVERY" >&2
  echo "  path of infra-apply-dev.yml with authorized_changes set to it." >&2
  exit 1
fi

# Normalize the override to a sorted, de-duplicated set, as ACTUAL_SET is.
AUTH_SET="$(printf '%s\n' "${AUTHORIZED}" \
  | tr ',' '\n' \
  | tr -s '[:space:]' '\n' \
  | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' \
  | sed '/^$/d' \
  | sort -u)"

if [ -z "${AUTH_SET}" ]; then
  echo "tf-plan-destroy-guard: FAILED — TF_DESTROY_GUARD_AUTHORIZED_CHANGES was set but names no tokens. DO NOT APPLY." >&2
  echo "  An override that resolves to an empty set is a malformed instruction, not a" >&2
  echo "  request to authorize nothing; it is refused rather than downgraded to 'unset'." >&2
  exit 1
fi

# Whole-line literal membership (-Fx --). The set goes to grep through a
# here-document, not `printf | grep -q`, whose SIGPIPE under pipefail reads as
# "not a member".
set_contains() {
  grep -F -x -q -- "$2" <<EOF
$1
EOF
}

# IFS=newline with globbing off (`set -f`): an address can contain [ ] ", which
# an unquoted expansion could turn into a filename. Both loops run in this shell.
OLD_IFS="${IFS}"
IFS='
'
set -f

# Every member must look like an action-qualified token, so wildcards, a count
# and a bare address get an explicit refusal, not a confusing set mismatch.
for tok in ${AUTH_SET}; do
  [ -n "${tok}" ] || continue

  # (a) a bare number.
  case "${tok}" in
    *[!0-9]*) : ;;
    *)
      set +f; IFS="${OLD_IFS}"
      echo "tf-plan-destroy-guard: FAILED — authorized entry '${tok}' is a bare number. DO NOT APPLY." >&2
      echo "  Authorization is an exact SET of action-qualified change TOKENS, never a count:" >&2
      echo "  the same count is satisfied by a different — possibly data-bearing — set." >&2
      exit 1 ;;
  esac

  # (b) characters that cannot occur in a token.
  case "${tok}" in
    *[!A-Za-z0-9_.\[\]\"/:#=-]*)
      set +f; IFS="${OLD_IFS}"
      echo "tf-plan-destroy-guard: FAILED — authorized entry '${tok}' contains characters that cannot appear in a change token. DO NOT APPLY." >&2
      exit 1 ;;
  esac

  # (c) the action is mandatory: guessing a verb would authorize a decision
  #     nobody made.
  case "${tok}" in
    *:*) : ;;
    *)
      set +f; IFS="${OLD_IFS}"
      echo "tf-plan-destroy-guard: FAILED — authorized entry '${tok}' is not action-qualified. DO NOT APPLY." >&2
      echo "  Expected '<action>:<address>[#deposed=<key>]', e.g." >&2
      echo "    delete:module.native_otlp.azurerm_container_app.collector" >&2
      echo "    forget:module.cosmos_db.azurerm_cosmosdb_account.main" >&2
      echo "  A bare address cannot distinguish DESTROYING a resource from ORPHANING it out" >&2
      echo "  of Terraform management. There is no wildcard / boolean override form." >&2
      exit 1 ;;
  esac

  # Split on the first colon only: an index key may contain one.
  tok_verb="${tok%%:*}"
  tok_addr="${tok#*:}"

  case "${tok_verb}" in
    ''|*[!a-z-]*|-*)
      set +f; IFS="${OLD_IFS}"
      echo "tf-plan-destroy-guard: FAILED — authorized entry '${tok}' has an action qualifier ('${tok_verb}') that is not a terraform action verb. DO NOT APPLY." >&2
      exit 1 ;;
  esac

  case "${tok_addr}" in
    *.*) : ;;
    *)
      set +f; IFS="${OLD_IFS}"
      echo "tf-plan-destroy-guard: FAILED — authorized entry '${tok}' does not name a terraform resource address (expected e.g. delete:module.foo.azurerm_bar.baz). DO NOT APPLY." >&2
      exit 1 ;;
  esac
done

# Set equality in both directions, reported separately ("the plan grew" vs
# "the plan lost a change").
UNAUTHORIZED=""
for tok in ${ACTUAL_SET}; do
  [ -n "${tok}" ] || continue
  set_contains "${AUTH_SET}" "${tok}" || UNAUTHORIZED="${UNAUTHORIZED}${tok}
"
done

MISSING=""
for tok in ${AUTH_SET}; do
  [ -n "${tok}" ] || continue
  set_contains "${ACTUAL_SET}" "${tok}" || MISSING="${MISSING}${tok}
"
done

set +f
IFS="${OLD_IFS}"

if [ -n "${UNAUTHORIZED}" ] || [ -n "${MISSING}" ]; then
  echo "tf-plan-destroy-guard: FAILED — the plan's protected-change set is NOT the authorized set. DO NOT APPLY." >&2
  if [ -n "${UNAUTHORIZED}" ]; then
    echo "  planned but NOT authorized:" >&2
    # The accumulators end in a newline; drop the blank line it produces.
    printf '%s' "${UNAUTHORIZED}" | sed '/^$/d; s/^/    ✗ /' >&2
  fi
  if [ -n "${MISSING}" ]; then
    echo "  authorized but NOT in this plan (the plan has changed since review):" >&2
    printf '%s' "${MISSING}" | sed '/^$/d; s/^/    ? /' >&2
  fi
  echo "  Authorization names the exact action-qualified tokens reviewed. A matching COUNT" >&2
  echo "  is not a match, and neither is a matching ADDRESS under a different action:" >&2
  echo "  re-review the plan and re-authorize the changes it actually makes." >&2
  exit 1
fi

echo "tf-plan-destroy-guard: PASS — ${protected_count} protected change(s), exactly matching the authorized token set."
if [ "${protected_count}" -gt 0 ]; then
  echo "  DESTRUCTIVE APPLY AUTHORIZED — the changes listed above will be executed."
fi
exit 0
