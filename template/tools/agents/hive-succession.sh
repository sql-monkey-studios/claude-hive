#!/bin/bash
# Works out who holds the triagemaster role and writes it to $HIVE_STATE/triagemaster. Prints the holder.
# ONE rule decides it everywhere (issue #185, hive.md "TM liveness"): hive-tm-liveness.sh here, hub/src/shared/tmliveness.ts
# on the hub, both bound by tests/tm-liveness-vectors.json. In order:
#  1 the hub's verdict (hub-tm.txt, relayed by hive-voice.mjs) while it is fresh: the hub and the machines cannot disagree;
#  1b the hub is the one source of truth (owner 2026-12-01): on a hub-connected install a stale verdict never leads to a local
#    election; the last holder stays and this account steps down (to an eligible successor) if it was the holder (hub_authority).
#    Steps 2 and 3 run only with no hub, when the hub itself has been unreachable 30 min, or with HIVE_TM_LOCAL_RULE=1;
#  2 else the same rule run here on the same facts (hive_tm_facts: channel messages, hub-relayed and channel ticks, the studio
#    queue, usage stops). The holder is the first account in the queue that is eligible and holds a lease (ticked in 30 min);
#    #214: with a stale relay (peer-ticks.txt exists, over TM_RELAY_FRESH_SECS old) the previous holder stays while eligible
#    against a lower-ranked leased pick (reason "incumbent");
#  3 partitioned (no fresh hub relay and no fresh peer beacon): no new decision. The current holder stays, except that a holder
#    switched out hands the role to the top of the queue, and this account, if it holds the role, steps down to an eligible
#    successor (a machine waking from sleep never resumes on a pre-sleep verdict).
# With --post, a new holder that is this account sends "TM <handle> until <ISO> (from <previous>)" once (the hub stream shows the
# handover), and a holder nobody can replace says so once in the dev channel. No GitHub calls.
# SINGLE_ACCOUNT (and PRIVATE) mode: this account always holds the role.
. "$(dirname "$0")/hive-env.sh" || exit 1
[ "$SINGLE_ACCOUNT" != 1 ] || { hive_triagemaster; exit 0; }
now=$(date +%s)
hive_usage_backfill
post() { [ "$HIVE_ARG" = --post ] && [ -z "${HIVE_DRY_RUN:-}" ]; }; HIVE_ARG=${1:-}
# post_dev <text>: the dev channel (Discord, DISCORD=1 with a token and DISCORD_DEV_CHANNEL), else the owner's outbox
post_dev() {
  if [ "${DISCORD:-0}" = 1 ] && [ "$PRIVATE" != 1 ]; then
    . "$HIVE_DIR/hive-discord-env.sh"
    if [ -n "$HIVE_DISCORD_TOKEN" ] && [ -n "$HIVE_DISCORD_DEV" ]; then
      bash "${HIVE_DISCORD_SH:-$HIVE_DIR/hive-discord.sh}" post "$HIVE_DISCORD_DEV" "$1" >/dev/null 2>&1; return
    fi
  fi
  hive_outbox FIRE "$1"
}
queue=$(hive_queue)
[ -n "$queue" ] || { hive_triagemaster; exit 0; }
inq() { case " $(echo $queue) " in *" $1 "*) return 0;; esac; return 1; }
prev=$(cat "$HIVE_STATE/triagemaster" 2>/dev/null)
holder=""; src=""; tm_reason=""
# hub_authority: the hub decides (hive.md "TM liveness", owner 2026-12-01) when this install is hub-connected (HUB_URL in hive.conf or
# hub.conf, and its runner has relayed a verdict: hub-tm.txt) and the verdict is stale, unless the hub itself has been unreachable for
# HUB_DOWN_FALLBACK_SECS (30 min): then every machine falls back to the local rule below until it is back, so a hub outage never leaves
# the hive without a triagemaster. HIVE_TM_LOCAL_RULE=1 forces the local rule (an emergency switch).
hub_authority() {
  local url age
  [ "${HIVE_TM_LOCAL_RULE:-0}" != 1 ] && [ -f "$HIVE_STATE/hub-tm.txt" ] || return 1
  hive_tm_hub_verdict >/dev/null && return 1   # fresh, but naming nobody in this queue: the local rule, as before
  url=${HUB_URL:-$(sed -n 's/^HUB_URL=//p' "$HIVE_STATE/hub.conf" 2>/dev/null | head -n 1 | tr -d '"\r')}
  [ -n "$url" ] || return 1
  age=$(hive_file_age "$HIVE_STATE/hub-tm.txt")
  [ "$age" -lt "${HUB_DOWN_FALLBACK_SECS:-1800}" ] && return 0
  [ "$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${url%/}/healthz" 2>/dev/null)" = 200 ]   # up: this runner is the problem
}
if hv=$(hive_tm_hub_verdict) && inq "$hv"; then
  holder=$hv; src=hub
  hive_tm_eval; [ "$tm_holder" = "$holder" ] || tm_reason=""   # the local reason, only for the notices below
elif hub_authority; then
  # The hub is the one source of truth (owner 2026-12-01): a hub-connected install never elects a triagemaster itself. The verdict is
  # stale while the hub is up, so this machine's own runner is the problem: the last holder stays, and if that is this account it
  # steps down to the successor the rule names without it (the hub cannot see this account's ticks and moves the role). Nothing here
  # can make two triagemasters.
  src=hub-stale
  holder=$prev
  if [ -z "$holder" ] || [ "$holder" = "$HIVE_ACCOUNT" ] || ! inq "$holder"; then
    hive_tm_eval "$HIVE_ACCOUNT"
    case $tm_reason in takeover|leased|eligible) holder=$tm_holder;; *) holder="";; esac
    if [ -z "$holder" ]; then for h in $queue; do [ "$h" = "$HIVE_ACCOUNT" ] || { holder=$h; break; }; done; fi
    holder=${holder:-$HIVE_ACCOUNT}   # a queue of one: nobody else can hold it
  fi
  tm_reason=""
elif ! hive_tm_relay_fresh && ! hive_channel_fresh; then
  src=partition
  holder=${prev:-$(hive_queue_top)}
  inq "$holder" || holder=$(hive_queue_top)
  if to=$(hive_tm_takeover) && inq "${to%% *}"; then holder=${to%% *}; tm_reason=takeover   # a #hive failover needs no channel
  elif [ "$holder" = "$HIVE_ACCOUNT" ]; then
    hive_tm_eval "$HIVE_ACCOUNT"
    case $tm_reason in takeover|leased|eligible) holder=$tm_holder;; esac
  fi
else
  # #214: the relay existed but went stale (this runner is down, or the hub is unreachable from here) while the channel is up: the
  # holder from the last verdict stays while it is eligible, so this account never elects itself against a peer it cannot see
  inc=""; [ -f "$HIVE_STATE/peer-ticks.txt" ] && ! hive_tm_relay_fresh && [ "$prev" != "$HIVE_ACCOUNT" ] && inq "$prev" && inc=$prev
  TM_INCUMBENT=$inc hive_tm_eval; holder=${tm_holder:-$(hive_queue_top)}; src=local
fi
echo "$holder" > "$HIVE_STATE/triagemaster"
echo "$src ${tm_reason:--} $now" > "$HIVE_STATE/.tm-verdict"   # hive-tm-check.sh reports where the verdict came from
if [ "$holder" = "$HIVE_ACCOUNT" ] && [ -n "$prev" ] && [ "$holder" != "$prev" ] && post; then
  bash "$HIVE_DIR/hive-msg.sh" send TM "$holder until $(TZ=UTC hive_fmt $((now + 3600)) +%Y-%m-%dT%H:%M:%SZ) (from $prev)" >/dev/null 2>&1
fi
# nobody that is in can hold it (each offline or at its stop): the holder says so once in the dev channel
case $tm_reason in
  soonest-free|queue-head)
    if [ "$holder" = "$HIVE_ACCOUNT" ] && [ "$(cat "$HIVE_STATE/.tm-fallback" 2>/dev/null)" != "$holder" ] && post; then
      when=""; [ "$tm_reason" = soonest-free ] && hive_tm_stop "$holder" && [ "$v_free" -gt 0 ] && when=" Its usage frees up first, at $(hive_tzfmt "$v_free" '+%a %H:%M') $HIVE_TZ_LABEL."
      post_dev "No account that is in can hold the triagemaster role right now (each is offline or at its 5h or weekly stop), so $(hive_display_name "$holder") holds it until one can.$when" &&
        echo "$holder" > "$HIVE_STATE/.tm-fallback"
    fi;;
  *) rm -f "$HIVE_STATE/.tm-fallback";;
esac
echo "$holder"
