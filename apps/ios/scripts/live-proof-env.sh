# shellcheck shell=bash
# #1079: reads the Kit's live-proof files of `KEY=value` lines
# ($LIVE_PROOF_ACCOUNT, $LIVE_PROOF_RESOLVED). Sourced by live-proof-prove.sh
# and live-proof-verify.sh; never executed.
#
# A file is never sourced: a value is data, whatever it holds (spaces, `$`,
# quotes, `=`). Each line is KEY=value, split at the first `=`; blank lines and
# lines starting with `#` are skipped, and a trailing CR is dropped. A key
# given twice keeps its last value.

# kv_get FILE KEY: prints KEY's value from FILE (nothing when absent). Returns
# 0 when the key is there with a non-empty value, else 1.
kv_get() {
  local file=$1 want=$2 line key value found=""
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    case "$line" in '' | '#'*) continue ;; esac
    case "$line" in *=*) ;; *) continue ;; esac
    key=${line%%=*}
    if [ "$key" = "$want" ]; then
      value=${line#*=}
      found=1
    fi
  done <"$file"
  [ -n "$found" ] && [ -n "$value" ] || return 1
  printf '%s' "$value"
}

# kv_missing FILE KEY...: prints the KEYs FILE lacks (or holds empty),
# space-separated. Prints nothing when every one is there.
kv_missing() {
  local file=$1 key out=()
  shift
  for key in "$@"; do
    kv_get "$file" "$key" >/dev/null || out+=("$key")
  done
  [ "${#out[@]}" -eq 0 ] || printf '%s' "${out[*]}"
}
