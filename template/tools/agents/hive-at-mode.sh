#!/bin/bash
# Prints the AT state, e.g. "AT·night" or "MT". Mode file: $HIVE_STATE/at-mode (AT|MT, default AT).
# Day override (the owner asked for speed at night): $HIVE_STATE/day-until holds an epoch; day mode until then.
# Night hours (NIGHT_START..NIGHT_END) and TZ come from tools/agents/accounts/<handle>.conf.
# Appends "·TM off" while the ticket-maker switch (hive-ticketmaker.sh) is off.
#   hive-at-mode.sh              print the state
#   hive-at-mode.sh AT|MT        switch mode
#   hive-at-mode.sh day <hours>  run as day for that many hours; "day off" clears it
. "$(dirname "$0")/hive-env.sh" || exit 1
case "${1:-}" in
  AT|MT) echo "$1" > "$HIVE_STATE/at-mode"; echo "$1"; exit;;
  day) if [ "${2:-}" = off ]; then rm -f "$HIVE_STATE/day-until"; echo "day override cleared"; else echo $(( $(date +%s) + ${2:-3} * 3600 )) > "$HIVE_STATE/day-until"; echo "day until $(hive_fmt "$(cat "$HIVE_STATE/day-until")" '+%a %-I:%M %p') $TZ_LABEL"; fi; exit;;
esac
m=$(cat "$HIVE_STATE/at-mode" 2>/dev/null || echo AT); [ "$m" = MT ] && { echo MT; exit; }
echo "AT·$(hive_daynight)$([ "$(bash "$HIVE_DIR/hive-ticketmaker.sh")" = off ] && echo "·TM off")"
