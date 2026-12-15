#!/usr/bin/env bash
set -uo pipefail
f=${1:-}
since=${2:-}
[[ -n "$f" && -f "$f" ]] || { echo "no transcript"; exit 0; }
if [[ -n "$since" ]]; then
  written=$(date -r "$f" +%s 2>/dev/null) && started=$(jq -rn --arg s "$since" '$s | fromdateiso8601' 2>/dev/null) \
    || { echo "an unreadable transcript"; exit 0; }
  (( written > started )) || { echo "no transcript of its own"; exit 0; }
fi
n=$(jq -r '
  if type != "array" then error("not a transcript") else . end
  | [.[] | select(type == "object" and .type == "assistant") | .message.content[]?
      | select(type == "object" and .type == "tool_use" and .name == "Skill"
               and (.input.skill? // "") == "mattpocock-skills:code-review")
      | .id] as $calls
  | [.[] | select(type == "object" and .type == "user") | .message.content[]?
      | select(type == "object" and .type == "tool_result" and (.tool_use_id as $id | any($calls[]; . == $id)) and (.is_error // false) != true)]
  | length' "$f" 2>/dev/null) || { echo "an unreadable transcript"; exit 0; }
if [[ "$n" =~ ^[0-9]+$ ]] && (( n > 0 )); then echo used; else echo "no call to it in its transcript"; fi
