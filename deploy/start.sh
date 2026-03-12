#!/bin/sh

echo "Starting Agency Agent..."

# Fix ownership on mounted volumes (Docker creates them as root on fresh deploy)
chown -R node:node /home/node/.openclaw /data 2>/dev/null || true

# Bootstrap persistent toolbox directories
mkdir -p /data/tools/bin /data/tools/pip /data/tools/npm
chown -R node:node /data/tools

# Seed config on first run (bundled default copied into the volume)
CONFIG_DIR="${HOME}/.openclaw"
CONFIG_FILE="${CONFIG_DIR}/openclaw.json"
if [ ! -f "$CONFIG_FILE" ]; then
  echo "Seeding initial config with default agent..."
  mkdir -p "$CONFIG_DIR"
  cp /app/deploy/openclaw.json "$CONFIG_FILE"
  chown -R node:node "$CONFIG_DIR"
fi

# Fix workspace paths if they still use ~ (not expanded inside containers)
if grep -q '"~/' "$CONFIG_FILE" 2>/dev/null; then
  echo "Fixing workspace paths (~ not expanded in container)..."
  sed -i "s|\"~/|\"${HOME}/|g" "$CONFIG_FILE"
fi

# Ensure chatCompletions endpoint is enabled (needed for Fold LLM passthrough).
# Existing configs from earlier versions won't have this setting.
if ! grep -q '"chatCompletions"' "$CONFIG_FILE" 2>/dev/null; then
  echo "Enabling chatCompletions endpoint..."
  node -e "
    const fs=require('fs');
    const c=JSON.parse(fs.readFileSync('$CONFIG_FILE'));
    if(!c.gateway.http)c.gateway.http={};
    if(!c.gateway.http.endpoints)c.gateway.http.endpoints={};
    c.gateway.http.endpoints.chatCompletions={enabled:true};
    fs.writeFileSync('$CONFIG_FILE',JSON.stringify(c,null,2));
  "
fi

# Ensure maxSpawnDepth is set (v2026.3.7 native support replaces subagent-spawn patch).
# Required for coordinator agents to spawn worker sub-agents.
if ! grep -q '"maxSpawnDepth"' "$CONFIG_FILE" 2>/dev/null; then
  echo "Setting agents.defaults.subagents.maxSpawnDepth=2..."
  node -e "
    const fs=require('fs');
    const c=JSON.parse(fs.readFileSync('$CONFIG_FILE'));
    if(!c.agents)c.agents={};
    if(!c.agents.defaults)c.agents.defaults={};
    if(!c.agents.defaults.subagents)c.agents.defaults.subagents={};
    c.agents.defaults.subagents.maxSpawnDepth=2;
    fs.writeFileSync('$CONFIG_FILE',JSON.stringify(c,null,2));
  "
fi

# Ensure the main agent directory exists so auth setup has somewhere to write
mkdir -p /data/state/agents/main/agent
chown -R node:node /data/state

# Centralise auth-profiles: symlink every non-main agent to main's store.
# Prevents per-agent token cloning and wasted concurrent refresh attempts
# (see openclaw/openclaw#26322). All agents share one OAuth credential file.
MAIN_AUTH="/data/state/agents/main/agent/auth-profiles.json"
if [ -f "$MAIN_AUTH" ]; then
  for agent_dir in /data/state/agents/*/agent; do
    [ "$agent_dir" = "/data/state/agents/main/agent" ] && continue
    auth_file="${agent_dir}/auth-profiles.json"
    if [ -f "$auth_file" ] && [ ! -L "$auth_file" ]; then
      echo "Centralising auth: $(basename "$(dirname "$agent_dir")") -> main"
      rm "$auth_file"
      ln -s "$MAIN_AUTH" "$auth_file"
    elif [ ! -e "$auth_file" ]; then
      mkdir -p "$agent_dir"
      ln -s "$MAIN_AUTH" "$auth_file"
    fi
  done
fi

# Seed custom workspace templates before the gateway creates defaults.
# writeFileIfMissing in OpenClaw means our files take precedence if placed first.
# Skip BOOTSTRAP.md if onboarding is already complete (prevents re-seeding after restart).
WORKSPACE_DIR="${HOME}/.openclaw/workspaces/main"
STATE_FILE="${WORKSPACE_DIR}/.openclaw/workspace-state.json"
mkdir -p "$WORKSPACE_DIR"
ONBOARDING_DONE=""
if [ -f "$STATE_FILE" ] && grep -q '"onboardingCompletedAt"' "$STATE_FILE" 2>/dev/null; then
  ONBOARDING_DONE=1
fi
for tmpl in /app/deploy/templates/*.md; do
  [ -f "$tmpl" ] || continue
  tmpl_name="$(basename "$tmpl")"
  target="${WORKSPACE_DIR}/${tmpl_name}"
  if [ "$ONBOARDING_DONE" = "1" ] && [ "$tmpl_name" = "BOOTSTRAP.md" ]; then
    echo "Skipping BOOTSTRAP.md (onboarding complete)"
    continue
  fi
  if [ ! -f "$target" ]; then
    echo "Seeding workspace template: ${tmpl_name}"
    cp "$tmpl" "$target"
  fi
done

# Ensure all workspace files are owned by node
chown -R node:node "${HOME}/.openclaw"

# Sanitise config: remove keys that OpenClaw rejects (prevents crash loop).
# Our plugin used to write pluginData/_pluginRestart; agents may add preloadSkills.
node -e "
  const fs=require('fs');
  const c=JSON.parse(fs.readFileSync('$CONFIG_FILE'));
  let changed=false;
  for(const k of ['pluginData','_pluginRestart','name']){
    if(k in c){delete c[k];changed=true;}
  }
  for(const a of (c.agents?.list??[])){
    if('preloadSkills' in a){delete a.preloadSkills;changed=true;}
  }
  if(changed){
    fs.writeFileSync('$CONFIG_FILE',JSON.stringify(c,null,2));
    console.log('Config sanitised');
  }
"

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
