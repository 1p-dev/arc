#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
venv_dir="${VOICE_BOT_VENV:-$HOME/.local/share/player-one-dev/voice-bot-venv}"
python_bin="$venv_dir/bin/python"
log_path="$script_dir/../.local/voice-test/voice-bot.log"

if [[ ! -x "$python_bin" ]]; then
  printf 'voice-bot virtual environment not found at %s\n' "$python_bin" >&2
  printf 'create it with: python3 -m venv %s && %s/bin/pip install -r %s/requirements.txt\n' "$venv_dir" "$venv_dir" "$script_dir" >&2
  exit 1
fi

mkdir -p "$(dirname -- "$log_path")"
touch "$log_path"

cd "$script_dir"
export PYTHONPATH=src
printf 'voice-bot log: %s\n' "$log_path"
exec "$python_bin" -m uvicorn voice_bot.app:app --host 127.0.0.1 --port 7860 --reload --timeout-graceful-shutdown 3
