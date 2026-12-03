#!/usr/bin/env bash
# Prints `export` lines for the Verification Device that simdevice and the journeys read
# (MEATGEEK_DEVICE_ID, MEATGEEK_STATE_DIR, MEATGEEK_DPS_ID_SCOPE). eval "$(device.sh)".
#
#   In a pipeline agent run (AGENT_VERIFY_KIT_DIR set): the kit's device.env and state/.
#   Otherwise: meatgeek-dev-verify, its key in ~/.meatgeek-verify/, the ID scope from az.
#
# Only the two Verification Devices are ever printed; anything else (the owner's Pi
# meatgeek-proto-1 above all) exits 2 with "precondition unmet".
set -euo pipefail

ALLOWED='meatgeek-dev-verify meatgeek-dev-agent-verify'

if [ -n "${AGENT_VERIFY_KIT_DIR:-}" ]; then
  kit=$AGENT_VERIFY_KIT_DIR
  [ -f "$kit/device.env" ] && [ -d "$kit/state" ] \
    || { echo "precondition unmet: AGENT_VERIFY_KIT_DIR has no device.env and state/ (SKILL.md, In a pipeline agent run)" >&2; exit 2; }
  id=$(sed -n 's/^VERIFY_DEVICE_ID=//p' "$kit/device.env" | tail -1)
  scope=$(sed -n 's/^MEATGEEK_DPS_ID_SCOPE=//p' "$kit/device.env" | tail -1)
  state="$kit/state"
else
  id=meatgeek-dev-verify
  state="$HOME/.meatgeek-verify/$id"
  scope=${MEATGEEK_DPS_ID_SCOPE:-$(az iot dps list -g meatgeek-v2-dev-rg --query '[0].properties.idScope' -o tsv 2>/dev/null || true)}
fi

case " $ALLOWED " in
  *" $id "*) ;;
  *) echo "precondition unmet: '$id' is not a Verification Device ($ALLOWED); never the owner's Pi" >&2; exit 2 ;;
esac
[ -d "$state" ] || { echo "precondition unmet: no state dir $state for $id (features/README.md)" >&2; exit 2; }
[ -n "$scope" ] || { echo "precondition unmet: no DPS ID scope for $id" >&2; exit 2; }

printf 'export MEATGEEK_DEVICE_ID=%q MEATGEEK_STATE_DIR=%q MEATGEEK_DPS_ID_SCOPE=%q\n' "$id" "$state" "$scope"
