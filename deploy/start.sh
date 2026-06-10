#!/bin/sh

# Timestamped, prefixed logging so pod logs show what boot phase did what.
log()  { echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') [start] $*"; }
fail() { echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') [start] FATAL: $*" >&2; exit 1; }

log "Starting Easy..."

# A stale marker from a previous process/container must never make /health report
# ready before the current gateway has finished its compilation warm-up.
rm -f /tmp/gateway-ready /tmp/gateway-ready.json

# ── Root-only operations (volume mounts come in as root) ────────────
# chown stays non-fatal (pre-flight setup below fails the box if the
# consequence matters), but failures must be VISIBLE: a swallowed chown
# error on a fresh PVC is how tenant b4c5d6e8 booted with a root-owned
# workspace, lost its BOOTSTRAP.md seed, and silently skipped onboarding.
log "Fixing volume ownership (/home/node/.openclaw, /data)..."
if ! chown -R node:node /home/node/.openclaw /data; then
    log "WARNING: chown of /home/node/.openclaw or /data reported errors (see above)"
fi
mkdir -p /data/tools/bin /data/tools/pip /data/tools/npm
chown -R node:node /data/tools

# Make the Flowdown runtime CLI available to generated flow artifacts and
# provider processes in both documented forms:
# - FLOWDOWN_CLI_PATH points at the Node module
# - `flowdown` is available on PATH for non-JavaScript callers
cat > /data/tools/bin/flowdown <<'EOF'
#!/usr/bin/env sh
exec node /app/team-orchestration/flowdown/runtime/cli/flowdown.mjs "$@"
EOF
chmod 755 /data/tools/bin/flowdown
chown node:node /data/tools/bin/flowdown
export FLOWDOWN_CLI_PATH="${FLOWDOWN_CLI_PATH:-/app/team-orchestration/flowdown/runtime/cli/flowdown.mjs}"

# ── IP protection: gateway home must be mode 700 so agents (as their
#    own uid) cannot read openclaw.json, plugin source, session state.
#    Volume mounts can reset mode; reapply here.
chmod 700 /home/node

# ── Start sshd for sandbox agents (loopback-only, listens on 127.0.0.1:22) ──
if command -v sshd >/dev/null 2>&1; then
  mkdir -p /run/sshd
  /usr/sbin/sshd -e 2>&1 | sed 's/^/[sshd] /' &
  SSHD_PID=$!
  log "sshd started (pid $SSHD_PID, 127.0.0.1:22)"
fi

# ── Pre-flight setup (config, auth, templates -- runs as node) ──────
# Fail the container if setup fails. A partial seed (e.g. BOOTSTRAP.md
# missing after an EACCES) makes the onboarding gate read the tenant as
# already onboarded and silently skips the first-run chat -- far worse
# than a visible crash-loop that retries a clean boot.
log "Running pre-flight setup (docker-setup.mjs)..."
if ! su -s /bin/sh node -c "node /app/team-orchestration/scripts/docker-setup.mjs"; then
    fail "pre-flight setup failed; refusing to start the gateway (will retry on container restart)"
fi
log "Pre-flight setup finished."

# Ensure all workspace files are owned by node (setup may have created new files)
chown -R node:node /home/node/.openclaw /data/state

# ── Jiti cache: symlink /tmp/jiti to the image-layer cache ─────────
# The build-time warm-up bakes compiled TypeScript into
# /app/node_modules/.cache/jiti/. Jiti at runtime writes to /tmp/jiti
# by default. Symlink so runtime reads the pre-warmed cache.
if [ -d /app/node_modules/.cache/jiti ] && [ ! -e /tmp/jiti ]; then
    ln -s /app/node_modules/.cache/jiti /tmp/jiti
    log "Jiti cache: symlinked /tmp/jiti -> image-layer cache ($(ls /app/node_modules/.cache/jiti/ | wc -l) files)"
fi

# ── Start services ──────────────────────────────────────────────────
log "Starting OpenClaw gateway..."
# OPENCLAW_NO_RESPAWN disables the "full process restart" (spawn child +
# exit parent) that OpenClaw uses by default on Linux.  With this flag,
# SIGUSR1 triggers an in-process restart: the server tears down and
# restarts within the same Node process.  This avoids Docker detecting
# the parent exit and restarting the entire container (~8s overhead).
export OPENCLAW_NO_RESPAWN=1
su -s /bin/sh node -c "OPENCLAW_NO_RESPAWN=1 node /app/openclaw.mjs gateway --bind lan --port 18789" &
OPENCLAW_PID=$!
log "Gateway started (pid $OPENCLAW_PID)."

log "Starting Sidecar..."
su -s /bin/sh node -c "dotnet /app/sidecar/Sidecar.Api.dll" &
SIDECAR_PID=$!
log "Sidecar started (pid $SIDECAR_PID)."

trap "log 'Shutting down'; kill $OPENCLAW_PID $SIDECAR_PID 2>/dev/null; exit 0" TERM INT

while kill -0 $OPENCLAW_PID 2>/dev/null && kill -0 $SIDECAR_PID 2>/dev/null; do
    sleep 1
done

if ! kill -0 $OPENCLAW_PID 2>/dev/null; then
    log "Gateway process (pid $OPENCLAW_PID) exited unexpectedly"
fi
if ! kill -0 $SIDECAR_PID 2>/dev/null; then
    log "Sidecar process (pid $SIDECAR_PID) exited unexpectedly"
fi
kill $OPENCLAW_PID $SIDECAR_PID 2>/dev/null
exit 1
