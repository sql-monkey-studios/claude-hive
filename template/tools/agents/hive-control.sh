#!/bin/bash
# The hub's buttons land here (docs/hub/voice-protocol.md, "Controls"). Zero Claude tokens: hive-voice.mjs runs it for a
# `control` frame from the hub, in the checkout of the project the button was pressed for, with HIVE_ACCOUNT set.
#   hive-control.sh state                 print the current state
#   hive-control.sh ticketmaker on|off    hive-ticketmaker.sh on|off
#   hive-control.sh mode AT|MT            hive-at-mode.sh AT|MT
# Only these verbs and values run; anything else exits 2 and changes nothing. The scripts stay the single source of truth.
# On success it prints one JSON line {"mode":"AT|MT","ticketmaker":"on|off"} and, after a change, sends a fresh USAGE beacon
# in the background so every hub tab and peer sees the new state within seconds.
. "$(dirname "$0")/hive-env.sh" || exit 1
case "${1:-} ${2:-}" in
  "state ") ;;
  "ticketmaker on"|"ticketmaker off") bash "$HIVE_DIR/hive-ticketmaker.sh" "$2" >/dev/null || exit 1 ;;
  "mode AT"|"mode MT") bash "$HIVE_DIR/hive-at-mode.sh" "$2" >/dev/null || exit 1 ;;
  *) echo "usage: hive-control.sh state | ticketmaker on|off | mode AT|MT" >&2; exit 2 ;;
esac
m=$(cat "$HIVE_STATE/at-mode" 2>/dev/null | tr -d '\r '); [ "$m" = MT ] || m=AT
jq -cn --arg m "$m" --arg t "$(bash "$HIVE_DIR/hive-ticketmaker.sh")" '{mode:$m,ticketmaker:$t}'
[ "${1:-}" != state ] && [ "${HIVE_CONTROL_NOBEACON:-}" != 1 ] && { nohup bash "$HIVE_DIR/hive-beacon.sh" >/dev/null 2>&1 & }
exit 0
