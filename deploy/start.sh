#!/bin/sh

echo "Starting Agency Agent..."

# ── Root-only operations (volume mounts come in as root) ────────────
chown -R node:node /home/node/.openclaw /data 2>/dev/null || true
mkdir -p /data/tools/bin /data/tools/pip /data/tools/npm
chown -R node:node /data/tools

# ── Pre-flight setup (config, auth, templates -- runs as node) ──────
su -s /bin/sh node -c "node /app/team-orchestration/scripts/docker-setup.mjs"

# Ensure all workspace files are owned by node (setup may have created new files)
chown -R node:node /home/node/.openclaw /data/state

# ── Start services ──────────────────────────────────────────────────
echo "Starting OpenClaw gateway..."
su -s /bin/sh node -c "node /app/openclaw.mjs gateway --bind lan --port 18789" &
OPENCLAW_PID=$!

echo "Starting Sidecar..."
su -s /bin/sh node -c "dotnet /app/sidecar/Sidecar.Api.dll" &
SIDECAR_PID=$!

trap "echo Shutting down; kill $OPENCLAW_PID $SIDECAR_PID 2>/dev/null; exit 0" TERM INT

while kill -0 $OPENCLAW_PID 2>/dev/null && kill -0 $SIDECAR_PID 2>/dev/null; do
    sleep 1
done

echo "Process exited unexpectedly"
kill $OPENCLAW_PID $SIDECAR_PID 2>/dev/null
exit 1
