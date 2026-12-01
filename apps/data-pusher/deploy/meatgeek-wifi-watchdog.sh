#!/bin/sh
#
# meatgeek-wifi-watchdog: resets a Device's Wi-Fi when it stays offline (#554).
# remote-install.sh installs it as /usr/local/sbin/meatgeek-wifi-watchdog, and
# meatgeek-wifi-watchdog.timer runs it as root once a minute.
#
# A Raspberry Pi 4's Wi-Fi chip (BCM4345/6, brcmfmac) can get stuck after an
# access point rejects it: NetworkManager then retries forever and every
# attempt fails until the chip is reset. So, each run:
#
#   online   the default gateway answers a ping. Clears the outage; when there
#            was one, logs how long it lasted.
#   offline  no default route, or the gateway does not answer. The first
#            offline run records the outage's start. Then, at most one step per
#            run, each once per outage:
#              3 minutes offline   restart NetworkManager
#              6 minutes offline   reload the Wi-Fi driver (brcmfmac)
#             15 minutes offline   reboot, unless the watchdog rebooted the
#                                  Pi less than an hour ago; it then waits
#                                  until that hour has passed
#
# Every message goes to the journal with the tag wifi-watchdog:
#   journalctl -t wifi-watchdog
#
# The outage lives in /run, so a reboot starts a new one. The time of the last
# reboot lives in /var/lib, so it survives the reboot.
#
# Test seam: MEATGEEK_ROOT (default empty) prefixes both state paths. The
# tests put fake ip, ping, systemctl, modprobe, logger and date on PATH.

set -u

ROOT=${MEATGEEK_ROOT:-}
OUTAGE=$ROOT/run/meatgeek-wifi-watchdog
LAST_REBOOT=$ROOT/var/lib/meatgeek-wifi-watchdog.last-reboot

RESTART_NM_AFTER=180
RELOAD_DRIVER_AFTER=360
REBOOT_AFTER=900
REBOOT_AT_MOST_EVERY=3600

log() { logger -t wifi-watchdog "$*"; }

# gateway: prints the first default route's gateway, or nothing.
gateway() {
  # shellcheck disable=SC2046  # split ip's output into words on purpose
  set -- $(ip -4 route show default 2>/dev/null)
  while [ "$#" -ge 2 ]; do
    if [ "$1" = via ]; then
      printf '%s' "$2"
      return
    fi
    shift
  done
}

# number <text>: the text when it is a whole number, or 0.
number() {
  case "$1" in
    '' | *[!0-9]*) printf '0' ;;
    *) printf '%s' "$1" ;;
  esac
}

# duration <seconds>: "1h 2m 3s", leaving out leading zero units.
duration() {
  h=$(($1 / 3600))
  m=$(($1 % 3600 / 60))
  s=$(($1 % 60))
  if [ "$h" -gt 0 ]; then
    printf '%sh %sm %ss' "$h" "$m" "$s"
  elif [ "$m" -gt 0 ]; then
    printf '%sm %ss' "$m" "$s"
  else
    printf '%ss' "$s"
  fi
}

# The outage file: its first line is when the outage started (seconds since
# the epoch); each further line names a step already taken.
done_step() { grep -qx "$1" "$OUTAGE" 2>/dev/null; }
mark_step() { printf '%s\n' "$1" >>"$OUTAGE"; }

now=$(number "$(date +%s)")
# Without the time no step can be timed: do nothing rather than guess.
if [ "$now" -eq 0 ]; then
  log "date +%s gave no time; doing nothing this run"
  exit 0
fi
gw=$(gateway)

if [ -n "$gw" ] && ping -c 3 -W 2 "$gw" >/dev/null 2>&1; then
  if [ -f "$OUTAGE" ]; then
    started=$(number "$(head -n 1 "$OUTAGE")")
    rm -f "$OUTAGE"
    log "online again: gateway $gw answers after $(duration $((now - started))) offline"
  fi
  exit 0
fi

if [ ! -f "$OUTAGE" ]; then
  mkdir -p "$(dirname "$OUTAGE")"
  printf '%s\n' "$now" >"$OUTAGE"
  if [ -n "$gw" ]; then
    log "offline: gateway $gw does not answer"
  else
    log "offline: no default route"
  fi
  exit 0
fi

started=$(number "$(head -n 1 "$OUTAGE")")
# An unreadable start would make the outage decades long and take every step
# at once: start the outage over instead.
if [ "$started" -eq 0 ]; then
  printf '%s\n' "$now" >"$OUTAGE"
  log "offline: the outage's start was unreadable; counting from now"
  exit 0
fi
offline=$((now - started))

if [ "$offline" -ge "$RESTART_NM_AFTER" ] && ! done_step restart-networkmanager; then
  mark_step restart-networkmanager
  log "offline for $(duration "$offline"): restarting NetworkManager"
  systemctl restart NetworkManager || log "systemctl restart NetworkManager failed (exit $?)"
  exit 0
fi

if [ "$offline" -ge "$RELOAD_DRIVER_AFTER" ] && ! done_step reload-driver; then
  mark_step reload-driver
  log "offline for $(duration "$offline"): reloading the Wi-Fi driver (brcmfmac)"
  # brcmfmac_wcc uses brcmfmac, so it is removed with it; loading brcmfmac
  # loads it again. A kernel without brcmfmac_wcc fails the removal: try
  # brcmfmac alone.
  modprobe -r brcmfmac_wcc brcmfmac || modprobe -r brcmfmac || log "modprobe -r brcmfmac failed (exit $?)"
  modprobe brcmfmac || log "modprobe brcmfmac failed (exit $?)"
  exit 0
fi

if [ "$offline" -ge "$REBOOT_AFTER" ] && ! done_step reboot; then
  last=0
  [ -f "$LAST_REBOOT" ] && last=$(number "$(head -n 1 "$LAST_REBOOT")")
  # A clock behind the last reboot counts as within the hour: no reboot loop.
  if [ "$last" -gt 0 ] && [ $((now - last)) -lt "$REBOOT_AT_MOST_EVERY" ]; then
    if ! done_step reboot-deferred; then
      mark_step reboot-deferred
      log "offline for $(duration "$offline"): not rebooting, the watchdog rebooted $(duration $((now - last))) ago; waiting until an hour has passed"
    fi
    exit 0
  fi
  mark_step reboot
  mkdir -p "$(dirname "$LAST_REBOOT")"
  printf '%s\n' "$now" >"$LAST_REBOOT"
  log "offline for $(duration "$offline"): rebooting"
  systemctl reboot || log "systemctl reboot failed (exit $?)"
fi
exit 0
