#!/usr/bin/env bash
set -euo pipefail

cd /repo

export EASY_STATE_DIR="/tmp/openclaw-test"
export EASY_CONFIG_PATH="${EASY_STATE_DIR}/openclaw.json"

echo "==> Build"
pnpm build

echo "==> Seed state"
mkdir -p "${EASY_STATE_DIR}/credentials"
mkdir -p "${EASY_STATE_DIR}/agents/main/sessions"
echo '{}' >"${EASY_CONFIG_PATH}"
echo 'creds' >"${EASY_STATE_DIR}/credentials/marker.txt"
echo 'session' >"${EASY_STATE_DIR}/agents/main/sessions/sessions.json"

echo "==> Reset (config+creds+sessions)"
pnpm openclaw reset --scope config+creds+sessions --yes --non-interactive

test ! -f "${EASY_CONFIG_PATH}"
test ! -d "${EASY_STATE_DIR}/credentials"
test ! -d "${EASY_STATE_DIR}/agents/main/sessions"

echo "==> Recreate minimal config"
mkdir -p "${EASY_STATE_DIR}/credentials"
echo '{}' >"${EASY_CONFIG_PATH}"

echo "==> Uninstall (state only)"
pnpm openclaw uninstall --state --yes --non-interactive

test ! -d "${EASY_STATE_DIR}"

echo "OK"
