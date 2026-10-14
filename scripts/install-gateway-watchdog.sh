#!/usr/bin/env bash
# Install, verify or remove the runtime liveness watchdog on a bare-metal host
# (agency-agent#468). Pairs with runtime/src/infra/systemd-watchdog.ts.
#
# What it installs, all under the invoking user's systemd --user tree:
#   ~/.config/systemd/user/<unit>.service.d/35-liveness-watchdog.conf
#       WatchdogSec=<window>  NotifyAccess=all  WatchdogSignal=SIGKILL
#       Environment=PLAYER_ONE_WATCHDOG_RESTART_MARKER=%t/<unit>-watchdog-restart
#       ExecStopPost=%h/.config/player-one/gateway-watchdog-stop-post.sh
#   ~/.config/player-one/gateway-watchdog-stop-post.sh
#       writes the marker when $SERVICE_RESULT is "watchdog", so the next boot
#       can log an ERROR line and post the operator card.
#
# Why NotifyAccess=all, not main: the unit's MainPID is the CLI respawn wrapper
# (process title "openclaw"); the runtime whose event loop can wedge is its
# child, and the heartbeat is sent by systemd-notify from its own pid. With
# NotifyAccess=main systemd would discard every heartbeat and kill a healthy
# runtime every window.
#
# Safety: the drop-in is inert until the NEXT restart of the unit (verified on
# systemd 255: daemon-reload does not arm WatchdogSec on a running service).
# That restart MUST land on a build that sends heartbeats, or the watchdog kills
# the runtime every <window> seconds. This script therefore refuses to install
# unless the deployed dist contains the heartbeat module, and it never restarts
# unless told to with --restart.
#
# Usage (run on the host, or: ssh <host> 'bash -s -- [options]' < this-file):
#   bash scripts/install-gateway-watchdog.sh                # install, daemon-reload, no restart
#   bash scripts/install-gateway-watchdog.sh --restart      # ...then restart and confirm the arm line
#   bash scripts/install-gateway-watchdog.sh --status       # show what is installed and armed
#   bash scripts/install-gateway-watchdog.sh --uninstall    # remove the drop-in and hook
# Options:
#   --unit <name>     systemd --user unit (default: player-one-gateway)
#   --window <sec>    WatchdogSec (default: 120)
#   --force           install even if the deployed dist has no heartbeat module (DANGEROUS)

set -Eeuo pipefail

UNIT="player-one-gateway"
WINDOW=120
MODE="install"
RESTART=0
FORCE=0

log() { printf '[gateway-watchdog] %s\n' "$*"; }
fail() { printf '[gateway-watchdog] ERROR: %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --unit) UNIT="$2"; shift 2 ;;
    --window) WINDOW="$2"; shift 2 ;;
    --restart) RESTART=1; shift ;;
    --status) MODE="status"; shift ;;
    --uninstall) MODE="uninstall"; shift ;;
    --force) FORCE=1; shift ;;
    -h|--help) sed -n "2,34p" "${BASH_SOURCE[0]:-$0}" 2>/dev/null || true; exit 0 ;;
    *) fail "unknown option: $1" ;;
  esac
done

case "$WINDOW" in
  ''|*[!0-9]*) fail "--window must be an integer number of seconds" ;;
esac
[ "$WINDOW" -ge 30 ] || fail "--window below 30s leaves no margin over a 30s-capped heartbeat; refusing"

DROPIN_DIR="$HOME/.config/systemd/user/${UNIT}.service.d"
DROPIN="$DROPIN_DIR/35-liveness-watchdog.conf"
HOOK_DIR="$HOME/.config/player-one"
HOOK="$HOOK_DIR/gateway-watchdog-stop-post.sh"
HEARTBEAT_MARKER='watchdog armed:'   # the arm log line; present only in builds that heartbeat

systemctl --user cat "$UNIT" >/dev/null 2>&1 || fail "no systemd --user unit named $UNIT"

show_status() {
  log "unit: $UNIT"
  if [ -f "$DROPIN" ]; then log "drop-in: $DROPIN (installed)"; else log "drop-in: not installed"; fi
  if [ -x "$HOOK" ]; then log "stop-post hook: $HOOK (installed)"; else log "stop-post hook: not installed"; fi
  systemctl --user show "$UNIT" -p NotifyAccess -p WatchdogUSec -p Result -p NRestarts -p MainPID 2>/dev/null | sed 's/^/[gateway-watchdog]   /'
  local armed
  armed="$(journalctl --user -u "$UNIT" --no-pager -n 2000 -o cat 2>/dev/null | grep -F "$HEARTBEAT_MARKER" | tail -1 || true)"
  if [ -n "$armed" ]; then log "last arm line: $armed"; else log "last arm line: none in the last 2000 journal lines (not armed, or older)"; fi
}

resolve_dist_dir() {
  # ExecStart is "/usr/bin/node <entry> runtime ..." on mai and
  # "node ~/player-one-g1/1p.mjs gateway ..." on host.example.com; take the first
  # argument that looks like a JS entry and search its dist tree.
  local exec entry
  exec="$(systemctl --user show "$UNIT" -p ExecStart --value 2>/dev/null || true)"
  entry="$(printf '%s\n' "$exec" | grep -oE '[^ ;]+\.(m?js)' | head -1 || true)"
  [ -n "$entry" ] || return 1
  local dir
  dir="$(dirname "$entry")"
  if [ -d "$dir/dist" ]; then printf '%s\n' "$dir/dist"; else printf '%s\n' "$dir"; fi
}

check_deployed_heartbeat() {
  local dist
  dist="$(resolve_dist_dir || true)"
  if [ -z "$dist" ] || [ ! -d "$dist" ]; then
    log "could not resolve the deployed dist from ExecStart"
    return 1
  fi
  if grep -rlqF "$HEARTBEAT_MARKER" "$dist" --include='*.js' 2>/dev/null; then
    log "deployed build at $dist sends heartbeats (found '$HEARTBEAT_MARKER')"
    return 0
  fi
  log "deployed build at $dist has NO heartbeat module"
  return 1
}

write_hook() {
  mkdir -p "$HOOK_DIR"
  cat > "$HOOK.tmp" <<'HOOK'
#!/bin/sh
# ExecStopPost hook for the runtime liveness watchdog (agency-agent#468).
# Installed by scripts/install-gateway-watchdog.sh; do not edit by hand.
# systemd exposes $SERVICE_RESULT only here, never to the next ExecStart, so a
# watchdog kill is recorded in a marker the runtime consumes at its next boot
# (runtime/src/infra/systemd-watchdog.ts consumeWatchdogRestartMarker).
[ "${SERVICE_RESULT:-}" = "watchdog" ] || exit 0
[ -n "${PLAYER_ONE_WATCHDOG_RESTART_MARKER:-}" ] || exit 0
at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf 'result=%s\nat=%s\nexit=%s/%s\n' "$SERVICE_RESULT" "$at" "${EXIT_CODE:-}" "${EXIT_STATUS:-}" > "$PLAYER_ONE_WATCHDOG_RESTART_MARKER.tmp" \
  && mv -f "$PLAYER_ONE_WATCHDOG_RESTART_MARKER.tmp" "$PLAYER_ONE_WATCHDOG_RESTART_MARKER"
logger -t "${PLAYER_ONE_WATCHDOG_UNIT:-player-one-gateway}" -p user.err "gateway killed by the systemd watchdog at $at (event loop blocked past WatchdogSec); marker written for the next boot" 2>/dev/null || true
exit 0
HOOK
  chmod 755 "$HOOK.tmp"
  mv -f "$HOOK.tmp" "$HOOK"
}

write_dropin() {
  mkdir -p "$DROPIN_DIR"
  cat > "$DROPIN.tmp" <<EOF
# Runtime liveness watchdog (agency-agent#468).
# Installed by scripts/install-gateway-watchdog.sh; re-run it to change, --uninstall to remove.
#
# The runtime sends WATCHDOG=1 from a timer on its event loop every
# min(30s, WatchdogSec/4) via systemd-notify (runtime/src/infra/systemd-watchdog.ts).
# Miss the whole window and systemd SIGKILLs the cgroup and Restart= brings it back.
# NotifyAccess=all because MainPID is the CLI respawn wrapper, not the runtime
# child that beats, and systemd-notify sends from its own pid.
# WatchdogSignal=SIGKILL: a wedged loop cannot handle a signal anyway, and SIGABRT
# would stream a multi-hundred-MB core through the host's core handler first.
[Service]
WatchdogSec=${WINDOW}
NotifyAccess=all
WatchdogSignal=SIGKILL
Environment=PLAYER_ONE_WATCHDOG_RESTART_MARKER=%t/${UNIT}-watchdog-restart
Environment=PLAYER_ONE_WATCHDOG_UNIT=${UNIT}
ExecStopPost=%h/.config/player-one/gateway-watchdog-stop-post.sh
EOF
  mv -f "$DROPIN.tmp" "$DROPIN"
}

verify_unit() {
  if command -v systemd-analyze >/dev/null 2>&1; then
    # verify prints warnings for unrelated things on busy units; we only care
    # that it does not reject the file we wrote.
    if ! systemd-analyze --user verify "${UNIT}.service" 2>&1 | grep -F "35-liveness-watchdog.conf" ; then
      log "systemd-analyze verify: no complaints about the drop-in"
    else
      fail "systemd-analyze verify rejected the drop-in (see above); NOT safe to restart"
    fi
  fi
  # daemon-reload re-parses the drop-in; a syntax error surfaces here as a
  # 'Unknown key' or 'Failed to parse' journal line, and WatchdogUSec stays
  # 0 until the next restart either way.
  systemctl --user daemon-reload
  local parsed
  parsed="$(systemctl --user show "$UNIT" -p WatchdogUSec -p NotifyAccess 2>/dev/null | tr '\n' ' ')"
  log "after daemon-reload: $parsed(WatchdogUSec stays at the running value until the next restart)"
  if journalctl --user --since '-1 min' --no-pager -o cat 2>/dev/null | grep -iE "35-liveness-watchdog.conf.*(unknown|failed|invalid)"; then
    fail "systemd rejected a line in the drop-in (see above); NOT safe to restart"
  fi
}

do_restart() {
  log "restarting $UNIT ..."
  local since
  since="$(date '+%Y-%m-%d %H:%M:%S')"
  systemctl --user restart "$UNIT"
  local i armed=""
  for i in $(seq 1 45); do
    sleep 2
    armed="$(journalctl --user -u "$UNIT" --since "$since" --no-pager -o cat 2>/dev/null | grep -F "$HEARTBEAT_MARKER" | tail -1 || true)"
    [ -n "$armed" ] && break
  done
  local usec
  usec="$(systemctl --user show "$UNIT" -p WatchdogUSec --value)"
  if [ -n "$armed" ]; then
    log "armed: $armed"
    log "unit WatchdogUSec=$usec NotifyAccess=$(systemctl --user show "$UNIT" -p NotifyAccess --value)"
  else
    log "WARNING: no '$HEARTBEAT_MARKER' line within 90s. WatchdogUSec=$usec."
    log "If WatchdogUSec is non-zero and the gateway is not beating, systemd will kill it every ${WINDOW}s."
    log "Run: scripts/install-gateway-watchdog.sh --uninstall && systemctl --user restart $UNIT   to back out."
    exit 2
  fi
}

case "$MODE" in
  status)
    show_status
    ;;
  uninstall)
    rm -f "$DROPIN" "$HOOK"
    rmdir "$DROPIN_DIR" 2>/dev/null || true
    systemctl --user daemon-reload
    log "removed $DROPIN and $HOOK; the running process keeps beating harmlessly until its next restart"
    show_status
    ;;
  install)
    if ! check_deployed_heartbeat; then
      if [ "$FORCE" = 1 ]; then
        log "WARNING: --force given; installing anyway. Do NOT restart the unit until a heartbeating build is deployed."
      else
        fail "refusing to install: deploy a build containing runtime/src/infra/systemd-watchdog.ts first (or --force, and do not restart until you have)"
      fi
    fi
    write_hook
    write_dropin
    log "wrote $DROPIN"
    log "wrote $HOOK"
    verify_unit
    if [ "$RESTART" = 1 ]; then
      do_restart
    else
      log "installed but NOT armed: the watchdog takes effect at the next restart of $UNIT."
      log "Arm it with: systemctl --user restart $UNIT   (or re-run with --restart), then check: scripts/install-gateway-watchdog.sh --status"
    fi
    ;;
esac
