#!/bin/sh

# Timestamped, prefixed logging so pod logs show what boot phase did what.
log()  { echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') [start] $*"; }
fail() { echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') [start] FATAL: $*" >&2; exit 1; }

log "Starting Easy..."

# A stale marker from a previous process/container must never make /health report
# ready before the current gateway has finished its compilation warm-up.
rm -f /tmp/gateway-ready /tmp/gateway-ready.json

# ── Compatibility API transition ───────────────────────────────────
# Node owns the former sidecar HTTP surfaces. Canonical EASY_* values win;
# legacy Helm and Compose names remain accepted while deployments roll over.
export EASY_COMPAT_PUBLIC_PORT="${EASY_COMPAT_PUBLIC_PORT:-${Sidecar__PublicPort:-${SIDECAR_PUBLIC_PORT:-8080}}}"
export EASY_COMPAT_INTERNAL_PORT="${EASY_COMPAT_INTERNAL_PORT:-${Sidecar__InternalPort:-${SIDECAR_INTERNAL_PORT:-8081}}}"
export EASY_GATEWAY_INTERNAL_URL="${EASY_GATEWAY_INTERNAL_URL:-${Sidecar__GatewayInternalUrl:-${SIDECAR_GATEWAY_INTERNAL_URL:-http://127.0.0.1:${EASY_COMPAT_INTERNAL_PORT}}}}"

export EASY_SEED_USERNAME="${EASY_SEED_USERNAME:-${Sidecar__SeedUsername:-${SIDECAR_SEED_USERNAME:-}}}"
export EASY_SEED_PASSWORD="${EASY_SEED_PASSWORD:-${Sidecar__SeedPassword:-${SIDECAR_SEED_PASSWORD:-}}}" # secret-scan-ok: env mapping only
export EASY_GATEWAY_URL="${EASY_GATEWAY_URL:-${Sidecar__GatewayUrl:-${SIDECAR_GATEWAY_URL:-}}}"
export EASY_INTERNAL_SECRET="${EASY_INTERNAL_SECRET:-${Sidecar__InternalSecret:-${SIDECAR_INTERNAL_SECRET:-}}}" # secret-scan-ok: env mapping only
export EASY_ADMIN_API_URL="${EASY_ADMIN_API_URL:-${Sidecar__AdminApiUrl:-${SIDECAR_ADMIN_API_URL:-}}}"
export EASY_ADMIN_INSTANCE_TOKEN="${EASY_ADMIN_INSTANCE_TOKEN:-${Sidecar__InstanceToken:-${SIDECAR_INSTANCE_TOKEN:-${Sidecar__AdminInstanceToken:-${SIDECAR_ADMIN_INSTANCE_TOKEN:-}}}}}" # secret-scan-ok: env mapping only

# Keep the vault KEK outside OPENCLAW_STATE_DIR so normal state backups never
# contain both vault.db and its wrapping key. Platform operators can override
# this with a read-only mounted key ring or an external key provider.
if [ -z "${OPENCLAW_VAULT_KEY_FILE:-}" ]; then
    export OPENCLAW_VAULT_KEY_FILE=/home/node/.openclaw/vault-keys/keyring.json
    export OPENCLAW_VAULT_AUTO_INIT="${OPENCLAW_VAULT_AUTO_INIT:-1}"
    mkdir -p /home/node/.openclaw/vault-keys
    chown node:node /home/node/.openclaw/vault-keys
    chmod 700 /home/node/.openclaw/vault-keys
fi

# ── Root-only operations (volume mounts come in as root) ────────────
# chown stays non-fatal (pre-flight setup below fails the box if the
# consequence matters), but failures must be VISIBLE: a swallowed chown
# error on a fresh PVC is how tenant b4c5d6e8 booted with a root-owned
# workspace, lost its BOOTSTRAP.md seed, and silently skipped onboarding.
# The sweep stat-walks the ENTIRE persistent volume (both targets are on the
# same PVC -- ~119k files / ~18s of pod-start wall time on a large tenant)
# only to confirm ownership that is already correct after the first boot: the
# gateway only ever writes as `node`. Gate it behind a marker ON the volume so
# restarts skip the walk. A fresh or replaced PVC has no marker (it lives on the
# same disk), so it still gets the one-time fix. The marker is written ONLY after
# a clean sweep, so the b4c5d6e8 root-owned-workspace trap still retries on a
# partial failure instead of being masked. Bump the version suffix to force a
# one-time re-run across the fleet; delete the file to force it on one tenant.
#
# v2 (2026-07-04): the v1 blanket `chown -R node:node` predates sandbox agents.
# Sandbox agents (uid >= 20000, SANDBOX_UID_MIN in sandbox-agent.sh) legitimately
# own files they create in rw workspace shares -- a recursive chown would steal
# them. Reclaim ONLY wrong-owned files: root and stray sub-20000 uids, the debris
# of root `kubectl exec` sessions and mis-configured rclone daemons that leaves
# tenant files the gateway cannot edit (EACCES). On a fresh PVC everything
# arrives root-owned, so this still normalises the whole volume on first boot.
#
# `workspaces` is also a Kubernetes subPath mount point. Kubelet can materialise
# the mount point as root-owned on any boot, and fsGroup does not repair subPath
# ownership. Reclaim only this directory every boot; the marker below proves a
# previous deep sweep succeeded, not that this mount point is writable now.
mkdir -p /home/node/.openclaw/workspaces
chown node:node /home/node/.openclaw/workspaces

# v3 (2026-07-13): force one fleet-wide deep repair after the workspace subPath
# marker gap. Subsequent boots keep this marker and run only the O(1) mount-point
# repair above.
OWNERSHIP_MARKER=/home/node/.openclaw/.easy-volume-ownership-v3
if [ -f "$OWNERSHIP_MARKER" ]; then
    log "Volume ownership already normalised (marker present); skipping ownership sweep."
else
    log "Reclaiming wrong-owned files (/home/node/.openclaw, /data; preserving sandbox uids >= 20000)..."
    if find /home/node/.openclaw /data ! -uid 1000 ! -uid +19999 -exec chown node:node {} +; then
        printf 'ownership normalised %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$OWNERSHIP_MARKER" \
            && chown node:node "$OWNERSHIP_MARKER"
        rm -f /home/node/.openclaw/.easy-volume-ownership-v1 \
            /home/node/.openclaw/.easy-volume-ownership-v2
        log "Ownership sweep done; wrote marker $OWNERSHIP_MARKER (skipped next boot)."
    else
        log "WARNING: ownership sweep reported errors (see above); marker NOT written, will retry next boot."
    fi
fi
# Persistent, user-controlled tool installs live on the PVC (/data/state/tools), so
# anything the user or their agent installs (npm -g, pip, cargo, go, or a downloaded
# binary) survives restarts and image rolls. The old /data/tools was the overlay and
# was wiped on every roll. Created here at boot because the PVC mounts over
# /data/state at runtime (a build-time mkdir under it would be hidden).
# /data/state/gws holds gws's persisted credentials (GOOGLE_WORKSPACE_CLI_CONFIG_DIR).
# Own the DIRECTORIES only, non-recursively. start.sh runs as root, so mkdir makes
# these dirs root-owned and they need fixing -- but the CONTENTS are installed by the
# user/agent as `node` and are already node-owned. A recursive `chown -R` here re-walks
# the ENTIRE tool tree every boot (npm/pip/cargo/uv caches grow without bound: ~4.3s and
# climbing on a tenant with large caches) only to confirm ownership -- the same #89
# volume-chown trap (68cbabf7) on a new path. Non-recursive chown of the fixed dir set is
# O(dirs), self-heals any dir a future image adds to the list, and never touches the
# caches. A marker gate is wrong here (unlike the static volume): the tool-set changes
# over image versions, so a gated skip would strand newly-added root-owned dirs. The
# first-boot safety net for any stray root-owned CONTENT is the gated recursive
# `chown -R /data/state` after pre-flight below.
TOOL_DIRS="/data/state/tools/bin /data/state/tools/npm /data/state/tools/pip \
  /data/state/tools/cargo /data/state/tools/rustup /data/state/tools/go \
  /data/state/tools/uv/tools /data/state/tools/uv/python /data/state/tools/uv/cache \
  /data/state/gws"
mkdir -p $TOOL_DIRS
chown node:node /data/state/tools /data/state/tools/uv $TOOL_DIRS

# Make the Flowdown runtime CLI available to generated flow artifacts and
# provider processes in both documented forms:
# - FLOWDOWN_CLI_PATH points at the Node module
# - `flowdown` is available on PATH for non-JavaScript callers
cat > /data/state/tools/bin/flowdown <<'EOF'
#!/usr/bin/env sh
exec node /app/team-orchestration/flowdown/runtime/cli/flowdown.mjs "$@"
EOF
chmod 755 /data/state/tools/bin/flowdown
chown node:node /data/state/tools/bin/flowdown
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

# Ensure files created by pre-flight setup are node-owned. docker-setup.mjs runs
# AS node (su above), so it cannot create root-owned files -- this is
# belt-and-braces. Gate it behind the same one-time marker as the boot-time
# sweep so it does not re-walk the whole volume (~11s) on every restart. On a
# fresh PVC the boot-time sweep writes the marker before this point, and
# pre-flight's node-owned files need no fix; if that sweep FAILED (no marker),
# this still runs as the backup. Same uid rules as above: never steal
# sandbox-agent-owned files (uid >= 20000).
if [ ! -f "$OWNERSHIP_MARKER" ]; then
    find /home/node/.openclaw /data/state ! -uid 1000 ! -uid +19999 -exec chown node:node {} + || true
fi

# ── Jiti cache: symlink /tmp/jiti to the image-layer cache ─────────
# The build-time warm-up bakes compiled TypeScript into
# /app/node_modules/.cache/jiti/. Jiti at runtime writes to /tmp/jiti
# by default. Symlink so runtime reads the pre-warmed cache.
if [ -d /app/node_modules/.cache/jiti ] && [ ! -e /tmp/jiti ]; then
    ln -s /app/node_modules/.cache/jiti /tmp/jiti
    log "Jiti cache: symlinked /tmp/jiti -> image-layer cache ($(ls /app/node_modules/.cache/jiti/ | wc -l) files)"
fi

# ── Start gateway ───────────────────────────────────────────────────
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

trap "log 'Shutting down'; kill $OPENCLAW_PID 2>/dev/null; exit 0" TERM INT

while kill -0 $OPENCLAW_PID 2>/dev/null; do
    sleep 1
done

log "Gateway process (pid $OPENCLAW_PID) exited unexpectedly"
exit 1
