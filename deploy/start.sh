#!/bin/sh

echo "Starting Agency Agent..."

# Seed config on first run (bundled default copied into the volume)
CONFIG_DIR="${HOME}/.openclaw"
CONFIG_FILE="${CONFIG_DIR}/openclaw.json"
if [ ! -f "$CONFIG_FILE" ]; then
  echo "Seeding initial config with default agent..."
  mkdir -p "$CONFIG_DIR"
  cp /app/deploy/openclaw.json "$CONFIG_FILE"
fi

# Fix workspace paths if they still use ~ (not expanded inside containers)
if grep -q '"~/' "$CONFIG_FILE" 2>/dev/null; then
  echo "Fixing workspace paths (~ not expanded in container)..."
  sed -i "s|\"~/|\"${HOME}/|g" "$CONFIG_FILE"
fi

# Ensure the main agent directory exists so auth setup has somewhere to write
mkdir -p /data/state/agents/main/agent

# Seed custom workspace templates before the gateway creates defaults.
# writeFileIfMissing in OpenClaw means our files take precedence if placed first.
WORKSPACE_DIR="${HOME}/.openclaw/workspaces/main"
mkdir -p "$WORKSPACE_DIR"
for tmpl in /app/deploy/templates/*.md; do
  [ -f "$tmpl" ] || continue
  target="${WORKSPACE_DIR}/$(basename "$tmpl")"
  if [ ! -f "$target" ]; then
    echo "Seeding workspace template: $(basename "$tmpl")"
    cp "$tmpl" "$target"
  fi
done

echo "Starting OpenClaw gateway..."
node /app/openclaw.mjs gateway --bind lan --port 18789 &
OPENCLAW_PID=$!

echo "Starting Sidecar..."
dotnet /app/sidecar/Sidecar.Api.dll &
SIDECAR_PID=$!

trap "echo Shutting down; kill $OPENCLAW_PID $SIDECAR_PID 2>/dev/null; exit 0" TERM INT

while kill -0 $OPENCLAW_PID 2>/dev/null && kill -0 $SIDECAR_PID 2>/dev/null; do
    sleep 1
done

echo "Process exited unexpectedly"
kill $OPENCLAW_PID $SIDECAR_PID 2>/dev/null
exit 1
