#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
log_path="$script_dir/../.local/voice-test/voice-bot.log"

if [[ ! -f "$log_path" ]]; then
  printf 'voice-bot log file not found at %s\n' "$log_path" >&2
  exit 1
fi

exec tail -n 120 -f "$log_path"
