#!/usr/bin/env bash
set -euo pipefail

cd /repo

export PLAYER_ONE_STATE_DIR="/tmp/player-one-test"
export PLAYER_ONE_CONFIG_PATH="${PLAYER_ONE_STATE_DIR}/1p.json"

echo "==> Build"
pnpm build

echo "==> Seed state"
mkdir -p "${PLAYER_ONE_STATE_DIR}/credentials"
mkdir -p "${PLAYER_ONE_STATE_DIR}/agents/main/sessions"
echo '{}' >"${PLAYER_ONE_CONFIG_PATH}"
echo 'creds' >"${PLAYER_ONE_STATE_DIR}/credentials/marker.txt"
echo 'session' >"${PLAYER_ONE_STATE_DIR}/agents/main/sessions/sessions.json"

echo "==> Reset (config+creds+sessions)"
pnpm 1p reset --scope config+creds+sessions --yes --non-interactive

test ! -f "${PLAYER_ONE_CONFIG_PATH}"
test ! -d "${PLAYER_ONE_STATE_DIR}/credentials"
test ! -d "${PLAYER_ONE_STATE_DIR}/agents/main/sessions"

echo "==> Recreate minimal config"
mkdir -p "${PLAYER_ONE_STATE_DIR}/credentials"
echo '{}' >"${PLAYER_ONE_CONFIG_PATH}"

echo "==> Uninstall (state only)"
pnpm 1p uninstall --state --yes --non-interactive

test ! -d "${PLAYER_ONE_STATE_DIR}"

echo "OK"
