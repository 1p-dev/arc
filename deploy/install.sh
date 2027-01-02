#!/usr/bin/env bash
# Self-hosted Arc one-line installer (Linux, macOS; Windows via WSL2 is not tested yet).
#
# Interactive install (fetches latest release and pins that exact version in .env):
#   curl -fsSL https://1p.dev/install | bash
#
# Unattended install:
#   curl -fsSL https://1p.dev/install | bash -s -- \
#     --non-interactive --password-file /path/to/pw \
#     --url https://arc.example.com --no-voice --install-docker \
#     --fold-gemini-key-file /path/to/gemini-key
#   (Arc's memory search, Fold, needs one embedding provider: a Gemini key file,
#   --fold-openrouter-key-file <path>, or your own Ollama with --fold-ollama-url <url>)
#
# Sends no telemetry. Never writes ARC_VERSION=latest. Never overwrites .env.

set -euo pipefail
# Never trace: a `bash -x install.sh` would print the operator password and API keys.
set +x

# ============================================================================
# USER-FACING STRINGS (kept in one place for review and edits)
# ============================================================================

# shellcheck disable=SC2034
MSG_BANNER_FMT='Arc installer (v%s)
Pinned release: v%s (never tracks latest). No telemetry is sent.'

MSG_LATEST_REFUSED='Error: "latest" is not allowed. Pass a pinned release version, for example:
  install.sh --version v4.1.0'

MSG_INVALID_VERSION_FMT='Error: invalid version "%s". Pass a release version such as v4.1.0 or 4.1.0.'

MSG_RELEASE_LOOKUP_FAILED='Could not check the latest Arc release from GitHub.
Check your internet connection, or pass a specific version with --version, for example:
  curl -fsSL https://1p.dev/install | bash -s -- --version v4.1.0'

MSG_PREFLIGHT_RAM_FMT='Memory check failed: found %s GB RAM; Arc requires at least 8 GB.
To continue anyway, re-run with --force-preflight.'

MSG_PREFLIGHT_DISK_FMT='Disk space check failed: found %s GB free in %s; Arc requires at least 15 GB.
Free up space or choose another folder with --dir, or re-run with --force-preflight.'

MSG_MISSING_CMD_FMT='Missing required command: %s.
Install %s and run the installer again.'

MSG_NATIVE_WINDOWS_REFUSED='This installer doesn'\''t run on Windows itself (Git Bash, MSYS2 or Cygwin).
Use WSL2 with Ubuntu instead (Windows via WSL2 is not tested yet):

  1. Open PowerShell as Administrator and run: wsl --install
  2. Restart your PC, then open "Ubuntu" from the Start menu.
     The first time, it asks you to create a Linux user name and password.
     Remember that password, because the installer asks for it when it sets up Docker.
  3. In the Ubuntu window, run the installer command again.

If wsl --install fails with error 0x80370102, make sure virtualisation is
enabled in your PC'\''s BIOS (usually under the CPU options), then run it again.
Arc needs 8 GB of memory inside WSL2, which gets half of the PC'\''s memory by default.
More help: https://github.com/1p-dev/arc/blob/main/deploy/README.md#windows-wsl2'

MSG_DOCKER_PROMPT_LINUX_FMT='Docker is not installed.
Install Docker Engine using Docker'\''s official script (https://get.docker.com) and add %s to the docker group (docker group members can gain root access on this machine)? [Y/n] '

MSG_DOCKER_INSTALLED_LINUX='Docker installed. You have been added to the docker group.
This installer will use sudo for Docker during this run. Log out and back in afterwards to run docker without sudo.'

MSG_DOCKER_INSTALLED_LINUX_NO_GROUP='Docker installed. Could not add your user to the docker group automatically.
This installer will use sudo for Docker during this run.'

MSG_DOCKER_PROMPT_WSL2_FMT='Docker is not installed inside this WSL2 distribution (Windows via WSL2 is not tested yet).
You can either install Docker Engine directly here using Docker'\''s official Linux script (https://get.docker.com), or cancel and enable Docker Desktop'\''s WSL 2 integration on Windows.

Install Docker Engine inside WSL2 and add %s to the docker group (docker group members can gain root access on this machine)? [Y/n] '

MSG_DOCKER_PROMPT_MACOS_NO_BREW='Docker is not installed.
On macOS, this installer sets up Homebrew (with telemetry disabled), Colima (4 CPUs, 8 GB RAM, started at login), and the Docker and Compose CLIs.

Install Homebrew, Colima, and the Docker CLIs now? [Y/n] '

MSG_DOCKER_PROMPT_MACOS_BREW='Docker is not installed.
Install Colima (4 CPUs, 8 GB RAM, started at login) and the Docker and Compose CLIs with Homebrew (telemetry disabled)? [Y/n] '

MSG_MACOS_8GB_NOTE='Note: this Mac has 8 GB of total memory. Starting Colima with 8 GB may slow macOS down.
You can pass --colima-memory 6 if you want to leave more memory for macOS.'

MSG_COMPOSE_PROMPT='Docker is installed, but the Docker Compose v2 plugin is missing.
Install the Docker Compose v2 plugin now? [Y/n] '

MSG_DOCKER_CANCELLED='Cancelled. Install Docker and the Compose v2 plugin first, then run this installer again.'

# shellcheck disable=SC2016
MSG_DOCKER_DAEMON_STOPPED='Docker is installed, but the Docker daemon is not running.
Start Docker (or run `colima start` on macOS) and try again.'

MSG_DOCKER_TOO_OLD_FMT='Arc needs Docker Engine %s or later and Docker Compose %s or later.
This computer has Docker Engine %s and Docker Compose %s.
Nothing was changed. Update Docker, then run this again.
%s'

MSG_DOCKER_UPDATE_DESKTOP='Docker Desktop: update it from its menu (Check for updates), or download the latest from https://docs.docker.com/desktop/.'

# shellcheck disable=SC2016  # backticks are literal text
MSG_DOCKER_UPDATE_COLIMA='Colima: run `brew upgrade colima docker docker-compose`, then `colima update`.
If the engine is still too old, `colima delete && colima start` rebuilds the Colima VM. On an older Colima that also removes its images, containers and volumes, including Arc'"'"'s data, so back up Arc first (see "Backing up" in README.md).'

MSG_DOCKER_UPDATE_MACOS_OTHER='Update your Docker app, or install Docker Desktop from https://docs.docker.com/desktop/.'

MSG_DOCKER_UPDATE_DOCKER_IO="Debian/Ubuntu docker.io package: Docker's own packages replace it. Follow https://docs.docker.com/engine/install/ubuntu/ (or /debian/), which removes docker.io first; your images, containers and volumes in /var/lib/docker are kept.
The installer's --install-docker does not do this: it only installs Docker where none is present."

# shellcheck disable=SC2016  # backticks are literal text
MSG_DOCKER_UPDATE_DOCKER_CE_APT='Docker from Docker'"'"'s repository: run `sudo apt-get update && sudo apt-get install --only-upgrade docker-ce docker-ce-cli docker-compose-plugin`.'

MSG_DOCKER_UPDATE_LINUX_OTHER='Follow https://docs.docker.com/engine/install/ for your Linux distribution.'

MSG_DOCKER_VERSION_UNKNOWN_FMT='Warning: could not read the Docker Engine or Compose version (found Engine "%s", Compose "%s"). Arc needs Engine %s+ and Compose %s+; carrying on.'

MSG_ALREADY_INSTALLED_FMT='Arc is already installed in %s (version v%s).
Your existing .env file will not be overwritten.'

MSG_ALREADY_INSTALLED_NEWER_PROMPT_FMT='A newer version is available: v%s -> v%s.
Run the upgrade now (a backup will be offered first)? [Y/n] '

MSG_ALREADY_INSTALLED_UPGRADE_HINT_FMT='To upgrade an existing installation, run:
  cd %s && ./upgrade.sh v%s'

MSG_PROMPT_DIR='Install directory [~/arc]: '
MSG_PROMPT_USERNAME='Operator username [admin]: '
MSG_PROMPT_PASSWORD='Operator password (input hidden): '
MSG_PROMPT_PASSWORD_CONFIRM='Confirm operator password: '
MSG_PROMPT_URL='Public address where you will open Arc [http://localhost:8080]: '
MSG_PROMPT_VOICE='Add real-time voice calls? [y/N] '

MSG_PROMPT_FOLD_EMBEDDING='Arc'"'"'s memory search (Fold) needs an embedding provider: it turns your text
into numbers so Arc can find things by meaning. Choose one:
  1) A Google Gemini API key (free tier; sends your text to Google)
  2) An OpenRouter API key (paid; sends your text to OpenRouter)
  3) Your own Ollama (vectors are made on your machines; you run it and pull the model)'
MSG_PROMPT_FOLD_EMBEDDING_CHOICE='Choice [1/2/3]: '
MSG_FOLD_GEMINI_STEPS='To get a free Gemini API key:
  1. Open https://aistudio.google.com/apikey and sign in with a Google account.
  2. Click "Create API key", then copy the key.
  3. Paste it below.
The free tier costs nothing; its limits are shown in AI Studio. On the free
tier Google may use what you send to improve its products.'
MSG_PROMPT_FOLD_GEMINI_KEY='Gemini API key (input hidden): '
MSG_PROMPT_FOLD_OPENROUTER_KEY='OpenRouter API key from https://openrouter.ai/keys (input hidden): '
MSG_FOLD_OLLAMA_NOTE='Ollama must be running where Fold can reach it, with the model pulled:
  ollama pull nomic-embed-text'
MSG_PROMPT_FOLD_OLLAMA_URL='Ollama URL [http://host.docker.internal:11434]: '
MSG_FOLD_EMBEDDING_CHOICE_INVALID='Please enter 1, 2 or 3.'
MSG_FOLD_KEY_EMPTY='A key is needed. Paste it, or press Ctrl+C to stop.'
MSG_FOLD_REQUIRED="Error: Fold memory search is part of Arc and can't be left out."
MSG_FOLD_EMBEDDING_MISSING='Error: Arc'"'"'s memory search needs an embedding provider. Re-run with one of:
  --fold-gemini-key-file <path>      a Google Gemini API key (free: https://aistudio.google.com/apikey)
  --fold-openrouter-key-file <path>  an OpenRouter API key
  --fold-ollama-url <url>            your own Ollama, e.g. http://host.docker.internal:11434
Nothing was changed.'
MSG_FOLD_OLLAMA_CHECK_FMT='Checking that Ollama answers at %s ...'
# shellcheck disable=SC2016  # backticks are literal text
MSG_FOLD_OLLAMA_UNREACHABLE_FMT='Warning: Ollama did not answer at %s. Fold memory search will not work until it does (start Ollama and run `ollama pull nomic-embed-text`). The install carries on.'
MSG_FOLD_OLLAMA_URL_INVALID_FMT='Invalid Ollama URL "%s": use http://host:port or https://host:port.'
MSG_FOLD_EMBEDDING_BOTH='Choose one embedding provider for Fold: pass only one of --fold-gemini-key-file, --fold-openrouter-key-file or --fold-ollama-url.'
MSG_FOLD_EMBEDDING_KEY_FILE_UNREADABLE_FMT='Cannot read Fold embedding key file: %s'
MSG_FOLD_EMBEDDING_KEY_FILE_EMPTY_FMT='Fold embedding key file is empty: %s'
MSG_FOLD_SUMMARY_FMT='Memory search (Fold) is part of Arc; it uses %s for embeddings.'

MSG_PASSWORD_MISMATCH='Passwords did not match. Try again.'
MSG_PASSWORD_EMPTY='Password cannot be empty. Try again.'

MSG_NO_TTY='Cannot prompt because no terminal is attached.
Re-run with --non-interactive and pass the required flags (--password or --password-file, and optionally --url, --username, an embedding provider (--fold-gemini-key-file, --fold-openrouter-key-file or --fold-ollama-url), --with-voice/--no-voice, --install-docker).
Run install.sh --help for all options.'

MSG_PROMPT_EOF='Input ended before an answer was given; stopping without writing .env.
For an unattended install, re-run with --non-interactive and the required flags (--password-file, and one embedding provider: --fold-gemini-key-file, --fold-openrouter-key-file or --fold-ollama-url).
Run install.sh --help for all options.'

MSG_PROMPT_TOO_MANY_INVALID='Too many invalid answers; stopping without writing .env.
For an unattended install, re-run with --non-interactive and the required flags (--password-file, and one embedding provider: --fold-gemini-key-file, --fold-openrouter-key-file or --fold-ollama-url).
Run install.sh --help for all options.'

MSG_UPGRADE_PROMPT_EOF_FMT='No answer: stopping. Nothing was changed.
To upgrade without prompts, run:
  cd %s && ./upgrade.sh v%s'

MSG_STEP_DOWNLOAD_FMT='Downloading Arc deploy files (v%s)...'
MSG_STEP_WRITE_ENV_FMT='Writing %s/.env (permissions 600) with generated secrets...'
MSG_STEP_PULL_FMT='Pulling images for v%s...'
MSG_STEP_START='Starting Arc...'
MSG_STEP_SMOKE='Running smoke check...'

MSG_SUCCESS_FMT='
Arc v%s is running at: %s

Next steps:
  1. Open %s and sign in as "%s".
  2. Open Accounts and connect an AI model provider.
  3. To upgrade later: cd %s && ./upgrade.sh <new-version>'

MSG_INSTALL_SMOKE_FAILED_FMT='Arc started, but the smoke check did not pass.
Your configuration is saved in %s/.env.

Check what happened:
  cd %s
  docker compose ps
  docker compose logs --tail 100 gateway
  ./smoke-check.sh'

MSG_COLIMA_PORT_FORWARD_FAILED_FMT='Arc is running in Colima, but Docker'\''s port forward from Colima to this Mac isn'\''t answering on http://localhost:%s.
Your configuration is saved in %s/.env.

Restart Colima, then run the smoke check:
  %s
  cd %s && ./smoke-check.sh'

MSG_REMOTE_DOCKER_REFUSED_FMT='Refusing to install on a remote Docker endpoint (%s). Switch to a local Docker context (for example: docker context use default, or unset DOCKER_HOST), or re-run with --allow-remote-docker if that remote machine is where you want to install Arc.'

MSG_UPGRADE_REMOTE_CHECK_NEXT='Note: the installed upgrade.sh does not yet support --allow-remote-docker; the remote-Docker check starts with the next upgrade.'

MSG_EXISTING_ARC_OTHER_DIR_FMT='Refusing to install Arc in %s: an existing Arc installation (Docker Compose project "%s", %s) was found in:
  %s

Only one Arc installation is supported per machine; installing into another folder would recreate those containers on top of the existing data.
Nothing was changed.

What to do:
  - To manage or upgrade the existing Arc, work in %s:
      %s
  - To move Arc to a new folder, stop it there (%s compose stop), move the folder yourself, and start it again from the new folder (%s compose up -d --force-recreate).
  - To remove the existing Arc and start fresh (deletes all existing Arc data volumes; back up first):
      %s && %s compose down -v
    Then run this installer again.'

MSG_EXISTING_ARC_OTHER_WIN_DIR_FMT='Refusing to install Arc in %s: an existing Arc installation (Docker Compose project "%s", %s) was found in a Windows folder:
  %s

Only one Arc installation is supported per machine; installing into another folder would recreate those containers on top of the existing data.
Nothing was changed.

What to do:
  - To manage or upgrade the existing Arc, run Docker Compose commands from Windows PowerShell in %s (or in WSL2 under %s if mounted).
  - To move Arc to a new folder, stop it there (docker compose stop), move the folder yourself, and start it again from the new folder (docker compose up -d --force-recreate).
  - To remove the existing Arc and start fresh (deletes all existing Arc data volumes; back up first), run "docker compose down -v" from Windows PowerShell in %s, then run this installer again.'

MSG_EXISTING_ARC_SAME_DIR_NO_ENV_FMT='Refusing to install Arc in %s: existing Arc containers for Docker Compose project "%s" (%s) already point to this folder, but %s/.env is missing.

This can happen if the Arc folder was moved or renamed without recreating its containers, or if .env was removed. Running a fresh install here would write new secrets on top of the existing data.
Nothing was changed.

What to do:
  - If you moved Arc to another folder, run "%s compose up -d --force-recreate" from the new folder so Docker records its new location (data volumes are kept).
  - If you want to keep using this installation, restore its .env file (or check your backups) instead of running a fresh install.
  - To remove the existing Arc and start fresh (deletes all existing Arc data volumes; back up first), inspect the existing containers (%s ps -a --filter label=com.docker.compose.project=%s), run "%s compose down -v" from its real folder, then run this installer again.'

MSG_EXISTING_ARC_UNKNOWN_DIR_FMT='Refusing to install Arc in %s: an existing Arc installation (Docker Compose project "%s", %s) was found on this machine, but its install folder could not be determined from Docker.

Only one Arc installation is supported per machine; installing into another folder would recreate those containers on top of the existing data.
Nothing was changed.

Inspect the existing containers first:
  %s ps -a --filter label=com.docker.compose.project=%s
Manage or move that installation from its own folder, or back up its data and remove it (%s compose down -v, which deletes all data volumes) before installing here.'

MSG_OTHER_COMPOSE_PROJECT_ARC_FMT='Refusing to install Arc in %s: another Docker Compose project named "%s" (%s) was found in:
  %s

Arc uses the fixed Docker Compose project name "%s" and cannot share that project name with another stack on the same machine.
Nothing was changed.

What to do:
  - Rename that other Compose project (for example by setting "name:" in its compose file) and recreate it, or install Arc on another machine.'

MSG_OTHER_COMPOSE_PROJECT_ARC_UNKNOWN_FMT='Refusing to install Arc in %s: another Docker Compose project named "%s" (%s) was found on this machine, and its folder could not be determined from Docker.

Arc uses the fixed Docker Compose project name "%s" and cannot share that project name with another stack on the same machine.
Nothing was changed.

Inspect the existing containers first:
  %s ps -a --filter label=com.docker.compose.project=%s
Rename that other Compose project (for example by setting "name:" in its compose file) and recreate it, or install Arc on another machine.'

MSG_EXISTING_ARC_VOLUMES_FMT='Refusing to install Arc in %s: existing Arc data volumes for Docker Compose project "%s" were found on this machine:
  %s

Running a fresh install here would generate new secrets on top of that existing data.
Nothing was changed.

What to do:
  - If you already have an Arc install folder, start or upgrade it from there (%s compose up -d or ./upgrade.sh).
  - To move an existing Arc to a new folder, move the existing folder yourself rather than running a fresh install.
  - To start fresh and delete all existing Arc data volumes (back up first), remove the old stack and volumes from the existing folder (%s compose down -v), or remove those volumes with:
      %s volume rm %s
    Then run this installer again.'

MSG_OTHER_COMPOSE_VOLUMES_ARC_FMT='Refusing to install Arc in %s: existing Docker volumes for another Compose project named "%s" were found on this machine:
  %s

Arc uses the fixed Docker Compose project name "%s" and cannot share that project name on the same machine.
Nothing was changed.

Inspect those volumes first:
  %s volume ls --filter label=com.docker.compose.project=%s
Rename or clean up that other project from its own folder, or install Arc on another machine.'

MSG_EXISTING_ARC_CHECK_FAILED_FMT='Refusing to install Arc: could not check Docker for an existing "arc" Compose project.
Nothing was changed.
Check that Docker is running and reachable (%s ps -a), then run this installer again.'

# ============================================================================
# DEFAULTS AND CONSTANTS
# ============================================================================

REPO_OWNER="${ARC_REPO_OWNER:-1p-dev}"
REPO_NAME="${ARC_REPO_NAME:-arc}"
API_BASE_URL="${ARC_API_BASE_URL:-https://api.github.com}"
RELEASE_BASE_URL="${ARC_RELEASE_BASE_URL:-https://github.com}"
DEFAULT_INSTALL_DIR="${HOME}/arc"
# Fixed Compose project name in deploy/docker-compose.yml (`name: arc`).
ARC_COMPOSE_PROJECT="arc"
MIN_RAM_MIB=7500
MIN_DISK_GIB=15
# docker-compose.yml mounts one subpath of a volume into Fold (volume.subpath),
# which needs Engine API 1.45 (Engine 26.0) and Compose 2.26.0. Older Compose
# rejects the whole file, so this floor holds with or without Fold.
MIN_DOCKER_ENGINE="26.0.0"
MIN_DOCKER_COMPOSE="2.26.0"

# Default companion pins if versions.env is absent during dry-run.
DEFAULT_FOLD_VERSION="0.6.4"
DEFAULT_QDRANT_IMAGE="qdrant/qdrant:v1.13.6"
DEFAULT_TRAEFIK_IMAGE="traefik:v3.6.25"

# Parsed CLI state
OPT_VERSION=""
OPT_DIR=""
OPT_DIR_SET=0
OPT_USERNAME=""
OPT_USERNAME_SET=0
OPT_PASSWORD=""
OPT_PASSWORD_FILE=""
OPT_URL=""
OPT_URL_SET=0
OPT_PORT=""
OPT_FOLD_OLLAMA_URL=""
OPT_FOLD_GEMINI_KEY_FILE=""
OPT_FOLD_OPENROUTER_KEY_FILE=""
OPT_FOLD_PROVIDER_FLAGS=0
OPT_WITH_VOICE=""
OPT_INSTALL_DOCKER=0
OPT_COLIMA_MEMORY=8
OPT_COLIMA_CPUS=4
OPT_UPGRADE=0
OPT_UPGRADE_VERSION=""
OPT_NON_INTERACTIVE=0
OPT_SKIP_SMOKE=0
OPT_FORCE_PREFLIGHT=0
OPT_ALLOW_REMOTE_DOCKER=0
OPT_DRY_RUN=0
OPT_OS_OVERRIDE=""
OPT_TARBALL_URL=""
OPT_API_BASE_URL=""
OPT_RELEASE_BASE_URL=""

USE_SUDO_DOCKER=0
TMP_WORK_DIR=""
TMP_ENV_FILE=""

cleanup() {
  if [[ -n "${TMP_WORK_DIR:-}" && -d "$TMP_WORK_DIR" ]]; then
    rm -rf "$TMP_WORK_DIR"
  fi
  if [[ -n "${TMP_ENV_FILE:-}" && -f "$TMP_ENV_FILE" ]]; then
    rm -f "$TMP_ENV_FILE"
  fi
}
# Ctrl-C or TERM stops the install: cleanup runs from the EXIT trap. (A trap that
# ran cleanup on INT or TERM would let the script carry on afterwards.)
trap cleanup EXIT
trap 'exit 130' INT TERM

# ============================================================================
# HELPERS
# ============================================================================

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Options:
  --version <ver>           Pin Arc version (e.g. v4.1.0 or 4.1.0; never "latest")
  --dir <path>              Install directory (default: ~/arc)
  --username <name>         Initial operator username (default: admin)
  --password <pw>           Initial operator password (visible in ps/history; prefer --password-file or PLAYER_ONE_SEED_PASSWORD)
  --password-file <path>    Read initial operator password from file
  --url <url>               Public browser URL (default: http://localhost:8080)
  --port <port>             Host HTTP port for Traefik (default: 8080)
  --fold-gemini-key-file <path>
                            Embedding provider for Arc's memory search (Fold): read a
                            Google Gemini API key from file (free tier; sends your
                            text to Google). Get one at https://aistudio.google.com/apikey
  --fold-openrouter-key-file <path>
                            Embedding provider: read an OpenRouter API key from file
                            (paid; sends your text to OpenRouter)
  --fold-ollama-url <url>   Embedding provider: your own Ollama
                            (e.g. http://host.docker.internal:11434)
                            One of these three is required.
  --with-voice              Enable real-time voice calls
  --no-voice                Disable real-time voice calls
  --install-docker          Consent to installing Docker / Colima if missing
  --colima-memory <GB>      Colima VM memory on macOS in GiB (default: 8)
  --colima-cpus <N>         Colima VM CPUs on macOS (default: 4)
  --upgrade [ver]           Upgrade an existing installation in --dir
  --non-interactive, -y     Do not prompt; require missing mandatory values via flags/env
  --skip-smoke              Skip ./smoke-check.sh after start
  --force-preflight         Continue despite low RAM or disk warning
  --allow-remote-docker     Allow installing on a remote Docker endpoint (ssh:// or non-local tcp://)
  --dry-run                 Print steps without changing the system
  --os <os>                 Override OS detection for --dry-run (linux|macos|wsl2|windows)
  --api-base-url <url>      Override GitHub API base URL for latest-release lookup (staging/tests)
  --release-base-url <url>  Override release archive base URL (staging/tests)
  --tarball-url <url>       Override release tarball URL (staging/tests)
  -h, --help                Show this help
EOF
}

die() {
  printf '%s\n' "$1" >&2
  exit "${2:-1}"
}

# Parse one value from a KEY=VALUE .env line the way Docker Compose (compose-go) does:
# a quoted value ends at its closing quote; an unquoted value ends at whitespace + '#'.
parse_env_value() {
  local val="$1"
  local val_trimmed="${val#"${val%%[![:space:]]*}"}"
  if [[ "$val_trimmed" == \'* ]]; then
    local rest="${val_trimmed:1}"
    if [[ "$rest" == *\'* ]]; then
      printf '%s' "${rest%%\'*}"
      return 0
    fi
    printf '%s' "$val_trimmed"
    return 0
  elif [[ "$val_trimmed" == \"* ]]; then
    local out="" ch next i=1 len=${#val_trimmed} closed=0
    while (( i < len )); do
      ch="${val_trimmed:i:1}"
      if [[ "$ch" == "\\" && $((i + 1)) -lt len ]]; then
        next="${val_trimmed:i+1:1}"
        case "$next" in
          '"'|'$'|"\\") out+="$next" ;;
          *) out+="\\$next" ;;
        esac
        i=$((i + 2))
      elif [[ "$ch" == '"' ]]; then
        closed=1
        break
      else
        out+="$ch"
        i=$((i + 1))
      fi
    done
    if (( closed == 1 )); then
      printf '%s' "$out"
      return 0
    fi
    printf '%s' "$val_trimmed"
    return 0
  else
    if [[ "$val_trimmed" == \#* ]]; then
      printf ''
      return 0
    fi
    val="${val_trimmed%%[[:space:]]#*}"
    val="${val%"${val##*[![:space:]]}"}"
    printf '%s' "$val"
    return 0
  fi
}

# Read a single key from a KEY=VALUE file without executing shell code.
read_env_value() {
  local file="$1"
  local target_key="$2"
  local line trimmed_line key val last_val="" found=0
  [[ -f "$file" ]] || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    trimmed_line="${line#"${line%%[![:space:]]*}"}"
    case "$trimmed_line" in
      ''|\#*) continue ;;
    esac
    if [[ "$trimmed_line" == *=* ]]; then
      key="${trimmed_line%%=*}"
      val="${trimmed_line#*=}"
      if [[ "$key" =~ ^export[[:space:]]+(.+)$ ]]; then
        key="${BASH_REMATCH[1]}"
      fi
      key="${key#"${key%%[![:space:]]*}"}"
      key="${key%"${key##*[![:space:]]}"}"
      if [[ "$key" == "$target_key" ]]; then
        last_val="$(parse_env_value "$val")"
        found=1
      fi
    fi
  done < "$file"
  if (( found == 1 )); then
    printf '%s' "$last_val"
    return 0
  fi
  return 1
}

# Warn (without failing) if shell COMPOSE_* steering exports differ from .env:
# this script strips them before calling docker compose, but a manual
# `docker compose` the user runs in the same shell would inherit them.
warn_shell_compose_vars() {
  local env_file="$1"
  local var shell_val env_val env_has
  for var in COMPOSE_PROFILES COMPOSE_PROJECT_NAME COMPOSE_FILE; do
    if [[ -z "${!var+x}" ]]; then
      continue
    fi
    shell_val="${!var}"
    env_has=0
    env_val=""
    if [[ -f "$env_file" ]] && env_val="$(read_env_value "$env_file" "$var")"; then
      env_has=1
    fi
    if (( env_has == 0 )); then
      [[ -n "$shell_val" ]] || continue
    elif [[ "$shell_val" == "$env_val" ]]; then
      continue
    fi
    # shellcheck disable=SC2016  # backticks are literal text
    printf 'Note: %s is set in your shell; this script ignores it, but a plain `docker compose` you run yourself in this shell would use it. Run `unset %s` first.\n' "$var" "$var" >&2
  done
}

# Format a value safely for compose-go's .env parser.
# Double-quoting with \, ", and $ escaped handles single quotes, spaces, '#',
# and literal '$' without Compose interpolation or parser errors.
format_env_value() {
  local val="$1"
  if [[ "$val" =~ ^[A-Za-z0-9_./:@+-]*$ ]]; then
    printf '%s' "$val"
  else
    local escaped="$val"
    escaped="${escaped//\\/\\\\}"
    escaped="${escaped//\"/\\\"}"
    escaped="${escaped//\$/\\\$}"
    printf '"%s"' "$escaped"
  fi
}

# Normalise version: accepts vX.Y.Z or X.Y.Z (with optional -prerelease).
# Rejects "latest" and invalid strings. Outputs X.Y.Z (no leading v).
normalize_version() {
  local raw="$1"
  local trimmed="${raw#v}"
  if [[ "$raw" == "latest" || "$trimmed" == "latest" ]]; then
    die "$MSG_LATEST_REFUSED" 2
  fi
  if [[ ! "$trimmed" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_INVALID_VERSION_FMT" "$raw")" 2
  fi
  printf '%s' "$trimmed"
}

# Compare two semver strings (X.Y.Z[-pre]). Echoes -1 if a<b, 0 if a==b, 1 if a>b.
semver_cmp() {
  local a="${1#v}"
  local b="${2#v}"
  local a_base="${a%%-*}"
  local b_base="${b%%-*}"
  local a_pre="" b_pre=""
  [[ "$a" == *-* ]] && a_pre="${a#*-}"
  [[ "$b" == *-* ]] && b_pre="${b#*-}"

  local a1 a2 a3 b1 b2 b3
  IFS='.' read -r a1 a2 a3 <<< "$a_base"
  IFS='.' read -r b1 b2 b3 <<< "$b_base"
  a1=$((10#${a1:-0})); a2=$((10#${a2:-0})); a3=$((10#${a3:-0}))
  b1=$((10#${b1:-0})); b2=$((10#${b2:-0})); b3=$((10#${b3:-0}))

  if (( a1 < b1 )); then echo -1; return; fi
  if (( a1 > b1 )); then echo 1; return; fi
  if (( a2 < b2 )); then echo -1; return; fi
  if (( a2 > b2 )); then echo 1; return; fi
  if (( a3 < b3 )); then echo -1; return; fi
  if (( a3 > b3 )); then echo 1; return; fi

  if [[ -z "$a_pre" && -z "$b_pre" ]]; then echo 0; return; fi
  if [[ -z "$a_pre" && -n "$b_pre" ]]; then echo 1; return; fi
  if [[ -n "$a_pre" && -z "$b_pre" ]]; then echo -1; return; fi
  if [[ "$a_pre" == "$b_pre" ]]; then echo 0; return; fi
  if [[ "$a_pre" < "$b_pre" ]]; then echo -1; else echo 1; fi
}

can_prompt() {
  if (( OPT_NON_INTERACTIVE == 1 )); then
    return 1
  fi
  if [[ -t 0 ]]; then
    return 0
  fi
  if ( exec </dev/tty >/dev/tty ) 2>/dev/null; then
    return 0
  fi
  return 1
}

# The local is not named "reply": printf -v into a caller variable of the
# same name would set this local instead, and the caller would read nothing.
prompt_line() {
  local prompt="$1"
  local out_var="$2"
  local secret="${3:-0}"
  local eof_msg="${4:-$MSG_PROMPT_EOF}"
  local line_reply=""
  local rc=0
  if ! can_prompt; then
    die "$MSG_NO_TTY" 2
  fi
  if [[ -t 0 ]]; then
    if (( secret == 1 )); then
      read -r -s -p "$prompt" line_reply || rc=$?
      printf '\n'
    else
      read -r -p "$prompt" line_reply || rc=$?
    fi
  else
    if (( secret == 1 )); then
      printf '%s' "$prompt" > /dev/tty 2>/dev/null || rc=$?
      if (( rc == 0 )); then
        read -r -s line_reply < /dev/tty || rc=$?
        printf '\n' > /dev/tty 2>/dev/null || true
      fi
    else
      printf '%s' "$prompt" > /dev/tty 2>/dev/null || rc=$?
      if (( rc == 0 )); then
        read -r line_reply < /dev/tty || rc=$?
      fi
    fi
  fi
  if (( rc != 0 )); then
    if (( secret == 0 )); then
      if [[ -t 0 ]]; then
        printf '\n'
      else
        printf '\n' > /dev/tty 2>/dev/null || true
      fi
    fi
    die "$eof_msg" 2
  fi
  line_reply="${line_reply%$'\r'}"
  printf -v "$out_var" '%s' "$line_reply"
}

prompt_yes_no() {
  local prompt="$1"
  local default_ans="$2" # y or n
  local eof_msg="${3:-$MSG_PROMPT_EOF}"
  local reply=""
  prompt_line "$prompt" reply 0 "$eof_msg"
  reply="${reply#"${reply%%[![:space:]]*}"}"
  reply="${reply%"${reply##*[![:space:]]}"}"
  if [[ -z "$reply" ]]; then
    [[ "$default_ans" == "y" ]]
    return $?
  fi
  case "$reply" in
    [Yy]|[Yy][Ee][Ss]) return 0 ;;
    *) return 1 ;;
  esac
}

# Variables owned by .env (secrets, service wiring, and Compose steering).
# Unset before calling `docker compose` so host shell exports never override
# .env; documented staging image overrides (PLAYER_ONE_*_IMAGE, FOLD_IMAGE,
# FOLD_VERSION, TRAEFIK_IMAGE, QDRANT_IMAGE) remain shell-settable.
COMPOSE_UNSET_VARS=(
  ARC_VERSION
  HTTP_PORT
  COMPOSE_FILE
  COMPOSE_PATH_SEPARATOR
  COMPOSE_PROJECT_NAME
  COMPOSE_PROFILES
  COMPOSE_ENV_FILES
  COMPOSE_IGNORE_ORPHANS
  PLAYER_ONE_GATEWAY_TOKEN
  PLAYER_ONE_INTERNAL_SECRET
  PLAYER_ONE_SEED_USERNAME
  PLAYER_ONE_SEED_PASSWORD
  PLAYER_ONE_PUBLIC_URL
  PLAYER_ONE_GATEWAY_URL
  PLAYER_ONE_CONTENT_URL
  PLAYER_ONE_CONTENT_HOST
  PLAYER_ONE_ROUTER_URL
  PLAYER_ONE_ROUTER_HOST
  SEARCH_INDEXER_API_KEY
  FOLD_URL
  FOLD_TOKEN
  FOLD_WORKSPACE_PREFIX
  ADMIN_BOOTSTRAP_TOKEN
  ADMIN_API_KEY
  LLM_PROVIDER_ARC_API_KEY
  GOOGLE_API_KEY
  OPENROUTER_API_KEY
  OLLAMA_URL
  INDEXING_MAX_FILE_BYTES
  INDEXING_CONCURRENCY
  CHUNK_SUMMARY_CONCURRENCY
  LLM_REQUEST_TIMEOUT_SECS
  VOICE_BOT_URL
  VOICE_BOT_PUBLIC_URL
  VOICE_BOT_LOG_LEVEL
  ANTHROPIC_API_KEY
  OPENAI_API_KEY
  TELEGRAM_BOT_TOKEN
  DISCORD_BOT_TOKEN
  SLACK_BOT_TOKEN
  SLACK_APP_TOKEN
)

run_docker() {
  if [[ "${1:-}" == "compose" ]]; then
    (
      unset "${COMPOSE_UNSET_VARS[@]}"
      if (( USE_SUDO_DOCKER == 1 )); then
        sudo docker "$@"
      else
        docker "$@"
      fi
    )
    return $?
  fi
  if (( USE_SUDO_DOCKER == 1 )); then
    sudo docker "$@"
  else
    docker "$@"
  fi
}

run_cmd() {
  if (( OPT_DRY_RUN == 1 )); then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
    return 0
  fi
  "$@"
}

# ============================================================================
# OS, ARCH, AND PREFLIGHT
# ============================================================================

detect_os() {
  if [[ -n "$OPT_OS_OVERRIDE" ]]; then
    printf '%s' "$OPT_OS_OVERRIDE"
    return 0
  fi
  if [[ -n "${ARC_INSTALL_OS_OVERRIDE:-}" ]]; then
    printf '%s' "$ARC_INSTALL_OS_OVERRIDE"
    return 0
  fi
  local uname_s
  uname_s="$(uname -s 2>/dev/null || echo unknown)"
  case "$uname_s" in
    Darwin)
      printf 'macos'
      ;;
    MINGW*|MSYS*|CYGWIN*)
      printf 'windows'
      ;;
    Linux)
      if [[ -n "${WSL_DISTRO_NAME:-}" ]] || grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null; then
        printf 'wsl2'
      else
        printf 'linux'
      fi
      ;;
    *)
      printf 'unknown'
      ;;
  esac
}

detect_arch() {
  if [[ -n "${ARC_INSTALL_ARCH_OVERRIDE:-}" ]]; then
    printf '%s' "$ARC_INSTALL_ARCH_OVERRIDE"
    return 0
  fi
  local uname_m
  uname_m="$(uname -m 2>/dev/null || echo unknown)"
  case "$uname_m" in
    arm64|aarch64) printf 'arm64' ;;
    x86_64|amd64) printf 'amd64' ;;
    *) printf '%s' "$uname_m" ;;
  esac
}

get_ram_mib() {
  if [[ -n "${ARC_INSTALL_MEM_MIB_OVERRIDE:-}" ]]; then
    printf '%s' "$ARC_INSTALL_MEM_MIB_OVERRIDE"
    return 0
  fi
  local os="$1"
  if [[ "$os" == "macos" ]]; then
    local bytes
    bytes="$(sysctl -n hw.memsize 2>/dev/null || echo 0)"
    echo $(( bytes / 1024 / 1024 ))
  elif [[ -r /proc/meminfo ]]; then
    local kb
    kb="$(awk '/^MemTotal:/ {print $2; exit}' /proc/meminfo 2>/dev/null || echo 0)"
    echo $(( kb / 1024 ))
  else
    echo 0
  fi
}

get_free_disk_gib() {
  if [[ -n "${ARC_INSTALL_DISK_GIB_OVERRIDE:-}" ]]; then
    printf '%s' "$ARC_INSTALL_DISK_GIB_OVERRIDE"
    return 0
  fi
  local target="$1"
  local probe="$target"
  while [[ ! -d "$probe" && "$probe" != "/" ]]; do
    probe="$(dirname -- "$probe")"
  done
  [[ -d "$probe" ]] || probe="/"
  local avail_kb
  avail_kb="$(df -Pk "$probe" 2>/dev/null | awk 'NR==2 {print $4}')"
  # -1 when df can't say; under 1 GiB free reads as 0, which is checked.
  if [[ -z "$avail_kb" || ! "$avail_kb" =~ ^[0-9]+$ ]]; then
    echo -1
  else
    echo $(( avail_kb / 1024 / 1024 ))
  fi
}

require_cmd() {
  local cmd="$1"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_MISSING_CMD_FMT" "$cmd" "$cmd")" 2
  fi
}

run_preflight() {
  local os="$1"
  local dir="$2"

  if (( OPT_DRY_RUN == 0 )); then
    require_cmd curl
    require_cmd tar
    require_cmd openssl
  fi

  local ram_mib ram_gb
  ram_mib="$(get_ram_mib "$os")"
  ram_gb=$(( (ram_mib + 512) / 1024 ))
  if (( ram_mib > 0 && ram_mib < MIN_RAM_MIB )); then
    if (( OPT_FORCE_PREFLIGHT == 0 )); then
      if [[ "${ARC_IN_CONTAINER:-0}" == "1" ]]; then
        die "$(printf 'Memory check failed: found %s GB RAM inside Docker; Arc requires at least 8 GB.\nRaise WSL 2 memory in %%USERPROFILE%%\\.wslconfig (under [wsl2], set memory=8GB or higher),\nthen run "wsl --shutdown" in PowerShell, restart Docker Desktop, and run the installer again.' "$ram_gb")" 1
      fi
      # shellcheck disable=SC2059
      die "$(printf "$MSG_PREFLIGHT_RAM_FMT" "$ram_gb")" 1
    fi
  fi

  local disk_gib
  disk_gib="$(get_free_disk_gib "$dir")"
  if (( disk_gib >= 0 && disk_gib < MIN_DISK_GIB )); then
    if (( OPT_FORCE_PREFLIGHT == 0 )); then
      # shellcheck disable=SC2059
      die "$(printf "$MSG_PREFLIGHT_DISK_FMT" "$disk_gib" "$dir")" 1
    fi
  fi
}

# ============================================================================
# DOCKER AND COMPOSE V2 SETUP
# ============================================================================

ensure_macos_compose_plugin_config() {
  local brew_prefix="$1"
  local plugin_dir="${brew_prefix}/lib/docker/cli-plugins"
  local docker_cfg_dir="${HOME}/.docker"
  local docker_cfg="${docker_cfg_dir}/config.json"

  if (( OPT_DRY_RUN == 1 )); then
    printf '[dry-run] configure cliPluginsExtraDirs=%q in %q\n' "$plugin_dir" "$docker_cfg"
    return 0
  fi

  mkdir -p "$docker_cfg_dir"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$docker_cfg" "$plugin_dir" <<'PY'
import json, os, sys
cfg_path, plugin_dir = sys.argv[1], sys.argv[2]
data = {}
if os.path.exists(cfg_path):
    try:
        with open(cfg_path, "r", encoding="utf-8") as fh:
            loaded = json.load(fh)
            if isinstance(loaded, dict):
                data = loaded
    except Exception:
        data = {}
dirs = data.get("cliPluginsExtraDirs")
if not isinstance(dirs, list):
    dirs = []
if plugin_dir not in dirs:
    dirs.append(plugin_dir)
data["cliPluginsExtraDirs"] = dirs
tmp_path = cfg_path + ".tmp"
with open(tmp_path, "w", encoding="utf-8") as fh:
    json.dump(data, fh, indent=2)
    fh.write("\n")
os.replace(tmp_path, cfg_path)
PY
  elif command -v jq >/dev/null 2>&1; then
    local tmp_cfg
    tmp_cfg="$(mktemp)"
    if [[ -f "$docker_cfg" ]]; then
      jq --arg d "$plugin_dir" '.cliPluginsExtraDirs = ((.cliPluginsExtraDirs // []) + [$d] | unique)' "$docker_cfg" > "$tmp_cfg"
    else
      jq -n --arg d "$plugin_dir" '{cliPluginsExtraDirs: [$d]}' > "$tmp_cfg"
    fi
    mv "$tmp_cfg" "$docker_cfg"
  fi
}

docker_reachable() {
  if docker info >/dev/null 2>&1; then
    USE_SUDO_DOCKER=0
    return 0
  fi
  if command -v sudo >/dev/null 2>&1 && sudo -n docker info >/dev/null 2>&1; then
    USE_SUDO_DOCKER=1
    return 0
  fi
  return 1
}

install_compose_plugin_linux() {
  if (( OPT_DRY_RUN == 1 )); then
    printf '[dry-run] install docker-compose-plugin via system package manager\n'
    return 0
  fi
  if command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update -qq
    sudo apt-get install -y -qq docker-compose-plugin
  elif command -v dnf >/dev/null 2>&1; then
    sudo dnf install -y -q docker-compose-plugin
  elif command -v yum >/dev/null 2>&1; then
    sudo yum install -y -q docker-compose-plugin
  elif command -v apk >/dev/null 2>&1; then
    sudo apk add --no-cache docker-cli-compose
  else
    die "Could not find a supported package manager to install docker-compose-plugin. Install Docker Compose v2 manually and try again." 1
  fi
}

# Enforce TLS 1.2+ on HTTPS URLs while still allowing http:// or file:// overrides in tests.
curl_fetch() {
  local url="$1"
  shift
  if [[ "$url" == https://* ]]; then
    curl --proto '=https' --tlsv1.2 -fsSL "$@" "$url"
  else
    curl -fsSL "$@" "$url"
  fi
}

setup_docker_linux_or_wsl2() {
  local os="$1"
  local current_user="${USER:-$(id -un)}"
  local prompt
  if [[ "$os" == "wsl2" ]]; then
    # shellcheck disable=SC2059
    prompt="$(printf "$MSG_DOCKER_PROMPT_WSL2_FMT" "$current_user")"
  else
    # shellcheck disable=SC2059
    prompt="$(printf "$MSG_DOCKER_PROMPT_LINUX_FMT" "$current_user")"
  fi

  if (( OPT_INSTALL_DOCKER == 0 )); then
    if ! prompt_yes_no "$prompt" "y"; then
      die "$MSG_DOCKER_CANCELLED" 1
    fi
  fi

  if (( OPT_DRY_RUN == 1 )); then
    printf '[dry-run] curl --proto '\''=https'\'' --tlsv1.2 -fsSL https://get.docker.com | sudo sh\n'
    if [[ "$os" == "wsl2" ]]; then
      printf '[dry-run] sudo systemctl enable --now docker || sudo service docker start\n'
    else
      printf '[dry-run] sudo systemctl enable --now docker\n'
    fi
    printf '[dry-run] sudo usermod -aG docker %q\n' "$current_user"
    return 0
  fi

  local get_docker_script
  get_docker_script="${TMP_WORK_DIR}/get-docker.sh"
  curl_fetch "https://get.docker.com" -o "$get_docker_script"
  sudo sh "$get_docker_script"

  if command -v systemctl >/dev/null 2>&1 && systemctl is-system-running >/dev/null 2>&1; then
    sudo systemctl enable --now docker || true
  elif command -v service >/dev/null 2>&1; then
    sudo service docker start || true
  fi

  if [[ -n "$current_user" && "$current_user" != "root" ]]; then
    USE_SUDO_DOCKER=1
    if sudo usermod -aG docker "$current_user"; then
      printf '%s\n' "$MSG_DOCKER_INSTALLED_LINUX"
    else
      printf '%s\n' "$MSG_DOCKER_INSTALLED_LINUX_NO_GROUP"
    fi
  fi
}

setup_docker_macos() {
  local arch="$1"
  export HOMEBREW_NO_ANALYTICS=1
  export DO_NOT_TRACK=1

  local has_brew=0
  if (( OPT_DRY_RUN == 1 )); then
    if [[ "${ARC_INSTALL_ASSUME_BREW:-0}" == "1" ]]; then
      has_brew=1
    fi
  elif command -v brew >/dev/null 2>&1 || [[ -x /opt/homebrew/bin/brew || -x /usr/local/bin/brew ]]; then
    has_brew=1
  fi

  local prompt="$MSG_DOCKER_PROMPT_MACOS_NO_BREW"
  if (( has_brew == 1 )); then
    prompt="$MSG_DOCKER_PROMPT_MACOS_BREW"
  fi

  if (( OPT_INSTALL_DOCKER == 0 )); then
    if ! prompt_yes_no "$prompt" "y"; then
      die "$MSG_DOCKER_CANCELLED" 1
    fi
  fi

  local ram_mib ram_gb
  ram_mib="$(get_ram_mib "macos")"
  ram_gb=$(( (ram_mib + 512) / 1024 ))
  if (( ram_gb > 0 && ram_gb <= 8 && OPT_COLIMA_MEMORY >= 8 )); then
    printf '%s\n' "$MSG_MACOS_8GB_NOTE"
  fi

  local colima_arch="x86_64"
  if [[ "$arch" == "arm64" ]]; then
    colima_arch="aarch64"
  fi

  if (( OPT_DRY_RUN == 1 )); then
    if (( has_brew == 0 )); then
      # shellcheck disable=SC2016
      printf '[dry-run] HOMEBREW_NO_ANALYTICS=1 DO_NOT_TRACK=1 NONINTERACTIVE=1 /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"\n'
    fi
    printf '[dry-run] HOMEBREW_NO_ANALYTICS=1 DO_NOT_TRACK=1 brew install colima docker docker-compose\n'
    ensure_macos_compose_plugin_config "/opt/homebrew"
    printf '[dry-run] colima start --cpu %s --memory %s --arch %s\n' "$OPT_COLIMA_CPUS" "$OPT_COLIMA_MEMORY" "$colima_arch"
    printf '[dry-run] HOMEBREW_NO_ANALYTICS=1 DO_NOT_TRACK=1 brew services start colima\n'
    return 0
  fi

  if (( has_brew == 0 )); then
    NONINTERACTIVE=1 /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
  fi

  if [[ -x /opt/homebrew/bin/brew ]]; then
    eval "$(/opt/homebrew/bin/brew shellenv)"
  elif [[ -x /usr/local/bin/brew ]]; then
    eval "$(/usr/local/bin/brew shellenv)"
  fi

  brew install colima docker docker-compose
  ensure_macos_compose_plugin_config "$(brew --prefix)"
  colima start --cpu "$OPT_COLIMA_CPUS" --memory "$OPT_COLIMA_MEMORY" --arch "$colima_arch"
  brew services start colima
}

ensure_docker() {
  local os="$1"
  local arch="$2"

  if (( OPT_DRY_RUN == 1 )); then
    if [[ "${ARC_INSTALL_ASSUME_DOCKER:-0}" == "1" ]]; then
      printf '[dry-run] Docker and Compose v2 already available\n'
      return 0
    fi
    if [[ "$os" == "macos" ]]; then
      setup_docker_macos "$arch"
    else
      setup_docker_linux_or_wsl2 "$os"
    fi
    return 0
  fi

  if ! command -v docker >/dev/null 2>&1; then
    if [[ "$os" == "macos" ]]; then
      setup_docker_macos "$arch"
    else
      setup_docker_linux_or_wsl2 "$os"
    fi
  elif ! docker_reachable; then
    if [[ "$os" == "macos" ]] && ! command -v colima >/dev/null 2>&1 && [[ ! -d /Applications/Docker.app ]]; then
      setup_docker_macos "$arch"
    else
      die "$MSG_DOCKER_DAEMON_STOPPED" 1
    fi
  fi

  if ! docker_reachable; then
    if command -v sudo >/dev/null 2>&1 && sudo docker info >/dev/null 2>&1; then
      USE_SUDO_DOCKER=1
    else
      die "$MSG_DOCKER_DAEMON_STOPPED" 1
    fi
  fi

  # An existing Engine below the floor stops here, before any Compose plugin install.
  check_docker_floor "$os" engine

  if ! run_docker compose version >/dev/null 2>&1; then
    if (( OPT_INSTALL_DOCKER == 0 )); then
      if ! prompt_yes_no "$MSG_COMPOSE_PROMPT" "y"; then
        die "$MSG_DOCKER_CANCELLED" 1
      fi
    fi
    if [[ "$os" == "macos" ]]; then
      export HOMEBREW_NO_ANALYTICS=1
      export DO_NOT_TRACK=1
      brew install docker-compose
      ensure_macos_compose_plugin_config "$(brew --prefix)"
    else
      install_compose_plugin_linux
    fi
    if ! run_docker compose version >/dev/null 2>&1; then
      die "Docker Compose v2 plugin still unavailable after installation." 1
    fi
  fi
}

# First "N.N" or "N.N.N" in a version string ("Docker Compose version v2.30.0" -> 2.30.0).
version_number() {
  if [[ "$1" =~ ([0-9]+\.[0-9]+(\.[0-9]+)?) ]]; then
    printf '%s\n' "${BASH_REMATCH[1]}"
  fi
}

# Refuse, before anything is written, a Docker too old for docker-compose.yml.
# A known version below the floor stops; a version that cannot be read only
# warns, since Compose itself still refuses the file.
check_docker_floor() {
  local os="$1" scope="${2:-all}"
  if (( OPT_DRY_RUN == 1 )); then
    if [[ "$scope" == "all" ]]; then
      printf '[dry-run] check Docker Engine >= %s and Docker Compose >= %s\n' "$MIN_DOCKER_ENGINE" "$MIN_DOCKER_COMPOSE"
    fi
    return 0
  fi
  local engine compose too_old=0
  engine="$(version_number "$(run_docker version --format '{{.Server.Version}}' 2>/dev/null || true)")"
  compose="$(version_number "$(run_docker compose version --short 2>/dev/null || true)")"
  if [[ -n "$engine" && "$(semver_cmp "$engine" "$MIN_DOCKER_ENGINE")" == "-1" ]]; then
    too_old=1
  fi
  if [[ -n "$compose" && "$(semver_cmp "$compose" "$MIN_DOCKER_COMPOSE")" == "-1" ]]; then
    too_old=1
  fi
  if (( too_old == 1 )); then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_DOCKER_TOO_OLD_FMT" "$MIN_DOCKER_ENGINE" "$MIN_DOCKER_COMPOSE" "${engine:-unknown}" "${compose:-unknown}" "$(docker_update_hint "$os")")" 1
  fi
  # "engine" scope runs before Compose is set up, so a missing Compose is expected there.
  if [[ "$scope" == "all" && ( -z "$engine" || -z "$compose" ) ]]; then
    # shellcheck disable=SC2059
    printf "$MSG_DOCKER_VERSION_UNKNOWN_FMT\n" "$engine" "$compose" "$MIN_DOCKER_ENGINE" "$MIN_DOCKER_COMPOSE" >&2
  fi
}

is_windows_drive_path() {
  case "$1" in
    [A-Za-z]:\\*|[A-Za-z]:/*) return 0 ;;
    *) return 1 ;;
  esac
}

windows_to_wsl_path() {
  local p="$1" drive rest
  drive="$(printf '%s' "${p:0:1}" | tr '[:upper:]' '[:lower:]')"
  rest="$(printf '%s' "${p:2}" | tr '\134' '/')"
  printf '/mnt/%s%s' "$drive" "$rest"
}

# Derive the directory from an absolute POSIX or Windows config_files path.
# Returns 1 for empty, "<no value>", or relative paths so callers treat them as unknown.
extract_config_dir() {
  local cfg="$1" dir=""
  [[ -n "$cfg" && "$cfg" != "<no value>" ]] || return 1
  if is_windows_drive_path "$cfg"; then
    if [[ "$cfg" == *\\* ]]; then
      dir="${cfg%\\*}"
      if [[ "${#dir}" -eq 2 ]]; then
        dir="${dir}\\"
      fi
    else
      dir="${cfg%/*}"
      if [[ "${#dir}" -eq 2 ]]; then
        dir="${dir}/"
      fi
    fi
    printf '%s' "$dir"
    return 0
  fi
  if [[ "$cfg" == /* ]]; then
    dirname -- "$cfg"
    return 0
  fi
  return 1
}

# Resolve a path (existing or not yet created) to an absolute, symlink-resolved
# physical path without relying on GNU readlink -m (absent on macOS).
canonicalize_path() {
  local p="$1"
  [[ -n "$p" ]] || return 1
  if is_windows_drive_path "$p"; then
    while [[ ${#p} -gt 3 ]]; do
      case "$p" in
        */|*\\) p="${p%?}" ;;
        *) break ;;
      esac
    done
    printf '%s' "$p"
    return 0
  fi
  if [[ "$p" != /* ]]; then
    p="${PWD}/${p}"
  fi
  local probe="$p"
  local suffix=""
  local base=""
  while [[ ! -d "$probe" && "$probe" != "/" ]]; do
    while [[ "$probe" == */ && "$probe" != "/" ]]; do
      probe="${probe%/}"
    done
    if [[ "$probe" == "/" ]]; then
      break
    fi
    base="${probe##*/}"
    probe="${probe%/*}"
    if [[ -z "$probe" ]]; then
      probe="/"
    fi
    if [[ -z "$base" || "$base" == "." ]]; then
      continue
    fi
    if [[ -z "$suffix" ]]; then
      suffix="$base"
    else
      suffix="${base}/${suffix}"
    fi
  done
  local resolved=""
  if [[ -d "$probe" ]]; then
    resolved="$(CDPATH='' cd -- "$probe" 2>/dev/null && pwd -P)" || resolved="$probe"
  else
    resolved="$probe"
  fi
  if [[ -n "$suffix" ]]; then
    if [[ "$resolved" == "/" ]]; then
      printf '/%s' "$suffix"
    else
      printf '%s/%s' "$resolved" "$suffix"
    fi
  else
    printf '%s' "$resolved"
  fi
}

# Shell-quote an argument portably across Bash 3.2 through Bash 5.2+ (avoids
# `${s//pat/rep}`, whose backslash rules changed under Bash 5.2 patsub_replacement).
shell_quote_arg() {
  local s="$1"
  if [[ "$s" =~ ^[A-Za-z0-9._:/-]+$ && "$s" != -* ]]; then
    printf '%s' "$s"
    return 0
  fi
  local out="" rest="$s"
  while [[ "$rest" == *"'"* ]]; do
    out="${out}${rest%%\'*}'\\''"
    rest="${rest#*\'}"
  done
  printf "'%s%s'" "$out" "$rest"
}

format_cd_cmd() {
  local dir="$1" quoted
  quoted="$(shell_quote_arg "$dir")"
  if [[ "$dir" == -* ]]; then
    printf 'cd -- %s' "$quoted"
  else
    printf 'cd %s' "$quoted"
  fi
}

# Strip control characters before showing text read from Docker labels or names.
sanitize_display_text() {
  printf '%s' "$1" | LC_ALL=C tr -d '[:cntrl:]'
}

is_arc_container_image() {
  case "$1" in
    ghcr.io/1p-dev/arc/*|ghcr.io/1p-dev/fold-community:*|*/1p-dev/arc/*|*/1p-dev/fold-community:*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

is_known_arc_volume() {
  case "$1" in
    "${ARC_COMPOSE_PROJECT}_player-one-home"|\
    "${ARC_COMPOSE_PROJECT}_player-one-state"|\
    "${ARC_COMPOSE_PROJECT}_player-one-tools"|\
    "${ARC_COMPOSE_PROJECT}_search-indexer-data"|\
    "${ARC_COMPOSE_PROJECT}_fold-data"|\
    "${ARC_COMPOSE_PROJECT}_fold-secret"|\
    "${ARC_COMPOSE_PROJECT}_qdrant-data")
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

# Refuse before changing anything if Docker already has a running or stopped
# `arc` Compose project (Arc or an unrelated project sharing the name `arc`),
# or leftover `arc` volumes (labelled or unlabelled Arc volumes after `down`
# or `restore.sh`). Runs after Step 4, so `${install_dir}/.env` is always absent.
check_existing_arc_project() {
  local install_dir="$1"
  local project_name="$ARC_COMPOSE_PROJECT"

  if (( OPT_DRY_RUN == 1 )); then
    printf '[dry-run] check Docker for an existing %q Compose project in another folder\n' "$project_name"
    return 0
  fi

  local docker_cmd="docker"
  if (( USE_SUDO_DOCKER == 1 )); then
    docker_cmd="sudo docker"
  fi

  local target_canon
  target_canon="$(canonicalize_path "$install_dir")"

  local ps_out=""
  if ! ps_out="$(run_docker ps -a \
    --filter "label=com.docker.compose.project=${project_name}" \
    --format '{{.ID}}|{{.State}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.service"}}|{{.Image}}|{{.Label "com.docker.compose.project.working_dir"}}' \
    2>/dev/null)"; then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_EXISTING_ARC_CHECK_FAILED_FMT" "$docker_cmd")" 1
  fi

  local found_any=0
  local has_running=0
  local same_dir_seen=0
  local same_dir_display=""
  local is_arc_project=0
  local has_svc_gateway=0
  local has_svc_front=0
  local -a other_dirs=()
  local -a other_dirs_canon=()
  local line cid state proj svc img workdir cfgfiles first_cfg dir_canon display_dir existing seen idx

  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -n "$line" ]] || continue
    IFS='|' read -r cid state proj svc img workdir <<< "$line"
    [[ -n "$cid" && "$proj" == "$project_name" ]] || continue
    found_any=1

    case "$state" in
      running|restarting|paused)
        has_running=1
        ;;
    esac

    if is_arc_container_image "$img"; then
      is_arc_project=1
    fi
    case "$svc" in
      search-indexer|fold)
        is_arc_project=1
        ;;
      gateway)
        has_svc_gateway=1
        ;;
      traefik|ui)
        has_svc_front=1
        ;;
    esac

    # Ignore relative working_dir values (must be absolute POSIX or Windows drive path).
    if [[ -n "$workdir" && "$workdir" != /* ]] && ! is_windows_drive_path "$workdir"; then
      workdir=""
    fi

    if [[ -z "$workdir" ]]; then
      cfgfiles="$(run_docker inspect --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$cid" 2>/dev/null || true)"
      cfgfiles="${cfgfiles%$'\r'}"
      first_cfg="${cfgfiles%%,*}"
      workdir="$(extract_config_dir "$first_cfg" || true)"
    fi

    if [[ -z "$workdir" ]]; then
      continue
    fi

    if (( is_arc_project == 0 )) && [[ "$workdir" == /* && -f "${workdir}/.env" ]]; then
      if read_env_value "${workdir}/.env" "ARC_VERSION" >/dev/null 2>&1 \
        || read_env_value "${workdir}/.env" "PLAYER_ONE_GATEWAY_TOKEN" >/dev/null 2>&1; then
        is_arc_project=1
      fi
    fi

    display_dir="$(sanitize_display_text "$workdir")"
    if [[ -z "$display_dir" ]]; then
      continue
    fi

    dir_canon="$(canonicalize_path "$workdir")"
    if [[ "$dir_canon" == "$target_canon" ]]; then
      same_dir_seen=1
      if [[ -z "$same_dir_display" ]]; then
        same_dir_display="$display_dir"
      fi
      continue
    fi

    seen=0
    if (( ${#other_dirs_canon[@]} > 0 )); then
      for existing in "${other_dirs_canon[@]}"; do
        if [[ "$existing" == "$dir_canon" ]]; then
          seen=1
          break
        fi
      done
    fi
    if (( seen == 0 )); then
      other_dirs+=("$display_dir")
      other_dirs_canon+=("$dir_canon")
    fi
  done <<< "$ps_out"

  if (( has_svc_gateway == 1 && has_svc_front == 1 )); then
    is_arc_project=1
  fi

  if (( found_any == 1 )); then
    # If container labels/images alone did not confirm Arc, check whether core Arc data volumes exist.
    if (( is_arc_project == 0 )); then
      local probe_vols=""
      if ! probe_vols="$(run_docker volume ls --format '{{.Name}}' 2>/dev/null)"; then
        # shellcheck disable=SC2059
        die "$(printf "$MSG_EXISTING_ARC_CHECK_FAILED_FMT" "$docker_cmd")" 1
      fi
      while IFS= read -r line || [[ -n "$line" ]]; do
        line="${line%$'\r'}"
        case "$line" in
          "${project_name}_player-one-home"|"${project_name}_player-one-state")
            is_arc_project=1
            break
            ;;
        esac
      done <<< "$probe_vols"
    fi

    local state_label="stopped"
    if (( has_running == 1 )); then
      state_label="running"
    fi

    if (( is_arc_project == 0 )); then
      local -a all_other_dirs=()
      if (( ${#other_dirs[@]} > 0 )); then
        all_other_dirs=("${other_dirs[@]}")
      fi
      if (( same_dir_seen == 1 )); then
        all_other_dirs+=("$same_dir_display")
      fi
      if (( ${#all_other_dirs[@]} > 0 )); then
        local dirs_display="${all_other_dirs[0]}"
        if (( ${#all_other_dirs[@]} > 1 )); then
          for (( idx = 1; idx < ${#all_other_dirs[@]}; idx++ )); do
            dirs_display="${dirs_display}"$'\n'"  ${all_other_dirs[$idx]}"
          done
        fi
        # shellcheck disable=SC2059
        die "$(printf "$MSG_OTHER_COMPOSE_PROJECT_ARC_FMT" \
          "$install_dir" "$project_name" "$state_label" "$dirs_display" "$project_name")" 1
      fi
      # shellcheck disable=SC2059
      die "$(printf "$MSG_OTHER_COMPOSE_PROJECT_ARC_UNKNOWN_FMT" \
        "$install_dir" "$project_name" "$state_label" "$project_name" "$docker_cmd" "$project_name")" 1
    fi

    if (( ${#other_dirs[@]} > 0 )); then
      local first_dir="${other_dirs[0]}"
      local dirs_display="$first_dir"
      local folder_ref="that folder"
      if (( ${#other_dirs[@]} > 1 )); then
        folder_ref="one of those folders"
        for (( idx = 1; idx < ${#other_dirs[@]}; idx++ )); do
          dirs_display="${dirs_display}"$'\n'"  ${other_dirs[$idx]}"
        done
      fi
      if is_windows_drive_path "$first_dir"; then
        local wsl_hint
        wsl_hint="$(windows_to_wsl_path "$first_dir")"
        # shellcheck disable=SC2059
        die "$(printf "$MSG_EXISTING_ARC_OTHER_WIN_DIR_FMT" \
          "$install_dir" "$project_name" "$state_label" "$dirs_display" "$first_dir" "$wsl_hint" "$first_dir")" 1
      fi
      local first_cd
      first_cd="$(format_cd_cmd "$first_dir")"
      # shellcheck disable=SC2059
      die "$(printf "$MSG_EXISTING_ARC_OTHER_DIR_FMT" \
        "$install_dir" "$project_name" "$state_label" "$dirs_display" "$folder_ref" "$first_cd" "$docker_cmd" "$docker_cmd" "$first_cd" "$docker_cmd")" 1
    fi

    if (( same_dir_seen == 1 )); then
      # Step 4 already handled any existing install with .env; reaching here means
      # containers still point at this folder while .env is missing (e.g. after moving
      # the folder without --force-recreate, or deleting .env). Never overwrite secrets.
      # shellcheck disable=SC2059
      die "$(printf "$MSG_EXISTING_ARC_SAME_DIR_NO_ENV_FMT" \
        "$install_dir" "$project_name" "$state_label" "$install_dir" "$docker_cmd" "$docker_cmd" "$project_name" "$docker_cmd")" 1
    fi

    # shellcheck disable=SC2059
    die "$(printf "$MSG_EXISTING_ARC_UNKNOWN_DIR_FMT" \
      "$install_dir" "$project_name" "$state_label" "$docker_cmd" "$project_name" "$docker_cmd")" 1
  fi

  # No `arc` containers exist; check both Compose-labelled volumes and unlabelled
  # Arc volumes (restore.sh creates volumes with bare `docker volume create`).
  local labelled_vols_out="" all_vols_out=""
  if ! labelled_vols_out="$(run_docker volume ls \
    --filter "label=com.docker.compose.project=${project_name}" \
    --format '{{.Name}}' \
    2>/dev/null)"; then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_EXISTING_ARC_CHECK_FAILED_FMT" "$docker_cmd")" 1
  fi
  if ! all_vols_out="$(run_docker volume ls --format '{{.Name}}' 2>/dev/null)"; then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_EXISTING_ARC_CHECK_FAILED_FMT" "$docker_cmd")" 1
  fi

  local -a arc_vols=()
  local -a other_proj_vols=()
  local vol_clean v_existing v_seen

  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -n "$line" ]] || continue
    vol_clean="$(sanitize_display_text "$line")"
    [[ -n "$vol_clean" ]] || continue
    if is_known_arc_volume "$vol_clean"; then
      v_seen=0
      if (( ${#arc_vols[@]} > 0 )); then
        for v_existing in "${arc_vols[@]}"; do
          if [[ "$v_existing" == "$vol_clean" ]]; then
            v_seen=1
            break
          fi
        done
      fi
      if (( v_seen == 0 )); then
        arc_vols+=("$vol_clean")
      fi
    else
      v_seen=0
      if (( ${#other_proj_vols[@]} > 0 )); then
        for v_existing in "${other_proj_vols[@]}"; do
          if [[ "$v_existing" == "$vol_clean" ]]; then
            v_seen=1
            break
          fi
        done
      fi
      if (( v_seen == 0 )); then
        other_proj_vols+=("$vol_clean")
      fi
    fi
  done <<< "$labelled_vols_out"

  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -n "$line" ]] || continue
    vol_clean="$(sanitize_display_text "$line")"
    [[ -n "$vol_clean" ]] || continue
    if is_known_arc_volume "$vol_clean"; then
      v_seen=0
      if (( ${#arc_vols[@]} > 0 )); then
        for v_existing in "${arc_vols[@]}"; do
          if [[ "$v_existing" == "$vol_clean" ]]; then
            v_seen=1
            break
          fi
        done
      fi
      if (( v_seen == 0 )); then
        arc_vols+=("$vol_clean")
      fi
    fi
  done <<< "$all_vols_out"

  if (( ${#arc_vols[@]} > 0 )); then
    local vols_csv="" vols_args="" v
    for v in "${arc_vols[@]}"; do
      if [[ -z "$vols_csv" ]]; then
        vols_csv="$v"
        vols_args="$(shell_quote_arg "$v")"
      else
        vols_csv="${vols_csv}, ${v}"
        vols_args="${vols_args} $(shell_quote_arg "$v")"
      fi
    done
    # shellcheck disable=SC2059
    die "$(printf "$MSG_EXISTING_ARC_VOLUMES_FMT" \
      "$install_dir" "$project_name" "$vols_csv" "$docker_cmd" "$docker_cmd" "$docker_cmd" "$vols_args")" 1
  fi

  if (( ${#other_proj_vols[@]} > 0 )); then
    local other_vols_csv="" v
    for v in "${other_proj_vols[@]}"; do
      if [[ -z "$other_vols_csv" ]]; then
        other_vols_csv="$v"
      else
        other_vols_csv="${other_vols_csv}, ${v}"
      fi
    done
    # shellcheck disable=SC2059
    die "$(printf "$MSG_OTHER_COMPOSE_VOLUMES_ARC_FMT" \
      "$install_dir" "$project_name" "$other_vols_csv" "$project_name" "$docker_cmd" "$project_name")" 1
  fi

  return 0
}

dpkg_package_installed() {
  local status
  # shellcheck disable=SC2016  # ${Status} is dpkg-query's own format field
  status="$(dpkg-query -W -f='${Status}' "$1" 2>/dev/null || true)"
  [[ "$status" == *"install ok installed"* ]]
}

# The exact way to update the Docker this computer has.
docker_update_hint() {
  local os="$1" docker_os
  docker_os="$(run_docker info --format '{{.OperatingSystem}}' 2>/dev/null || true)"
  if [[ "$docker_os" == *"Docker Desktop"* ]]; then
    printf '%s\n' "$MSG_DOCKER_UPDATE_DESKTOP"
  elif [[ "$os" == "macos" ]]; then
    if command -v colima >/dev/null 2>&1; then
      printf '%s\n' "$MSG_DOCKER_UPDATE_COLIMA"
    else
      printf '%s\n' "$MSG_DOCKER_UPDATE_MACOS_OTHER"
    fi
  elif dpkg_package_installed docker.io; then
    printf '%s\n' "$MSG_DOCKER_UPDATE_DOCKER_IO"
  elif dpkg_package_installed docker-ce || dpkg_package_installed docker-compose-plugin; then
    printf '%s\n' "$MSG_DOCKER_UPDATE_DOCKER_CE_APT"
  else
    printf '%s\n' "$MSG_DOCKER_UPDATE_LINUX_OTHER"
  fi
}

# Extract a Colima profile name from a Docker context or daemon name
# ("colima" / "colima-default" -> "default", "colima-<profile>" -> "<profile>").
colima_profile_from_name() {
  local name="$1"
  case "$name" in
    colima|colima-default)
      printf 'default'
      return 0
      ;;
    colima-?*)
      printf '%s' "${name#colima-}"
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

# Resolve the effective Docker daemon endpoint: DOCKER_HOST if set, else the
# active Docker context's endpoint.
resolve_docker_endpoint() {
  if [[ -n "${DOCKER_HOST:-}" ]]; then
    printf '%s' "$DOCKER_HOST"
    return 0
  fi
  if command -v docker >/dev/null 2>&1; then
    run_docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null | head -n 1 | tr -d '\r\n' || true
  fi
}

# Return 0 if the Docker endpoint is local (empty, unix://, npipe://, or tcp://
# targeting localhost, 127.0.0.1, or ::1). Return 1 for any remote endpoint.
is_local_docker_endpoint() {
  local raw="$1"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  [[ -z "$raw" ]] && return 0

  if [[ "$raw" != *"://"* ]]; then
    return 1
  fi
  local scheme rest authority host
  scheme="$(printf '%s' "${raw%%://*}" | tr '[:upper:]' '[:lower:]')"
  rest="${raw#*://}"
  case "$scheme" in
    unix|npipe)
      return 0
      ;;
    tcp)
      authority="${rest%%/*}"
      authority="${authority%%\?*}"
      authority="${authority%%#*}"
      authority="${authority##*@}"
      if [[ "$authority" == \[*\]* ]]; then
        host="${authority#\[}"
        host="${host%%\]*}"
      elif [[ "$authority" == *:*:* ]]; then
        host="$authority"
      else
        host="${authority%%:*}"
      fi
      host="$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')"
      case "$host" in
        localhost|127.0.0.1|::1) return 0 ;;
        *) return 1 ;;
      esac
      ;;
    *)
      return 1
      ;;
  esac
}

# Format a Docker endpoint as scheme://host only (never credentials, port, or path).
format_docker_endpoint_safe() {
  local raw="$1"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  if [[ "$raw" != *"://"* ]]; then
    local bare="${raw%%/*}"
    bare="${bare%%\?*}"
    bare="${bare%%#*}"
    bare="${bare##*@}"
    if [[ "$bare" == \[*\]* ]]; then
      bare="${bare%%\]*}]"
    elif [[ "$bare" != *:*:* ]]; then
      bare="${bare%%:*}"
    fi
    printf '%s' "${bare:-<unknown>}"
    return 0
  fi
  local scheme rest authority host
  scheme="$(printf '%s' "${raw%%://*}" | tr '[:upper:]' '[:lower:]')"
  rest="${raw#*://}"
  authority="${rest%%/*}"
  authority="${authority%%\?*}"
  authority="${authority%%#*}"
  authority="${authority##*@}"
  if [[ "$authority" == \[*\]* ]]; then
    host="${authority%%\]*}]"
  elif [[ "$authority" == *:*:* ]]; then
    host="[$authority]"
  else
    host="${authority%%:*}"
  fi
  printf '%s://%s' "$scheme" "${host:-<unknown>}"
}

check_remote_docker() {
  if (( OPT_ALLOW_REMOTE_DOCKER == 1 )); then
    return 0
  fi
  local endpoint
  endpoint="$(resolve_docker_endpoint)"
  if ! is_local_docker_endpoint "$endpoint"; then
    local safe_endpoint
    safe_endpoint="$(format_docker_endpoint_safe "$endpoint")"
    # shellcheck disable=SC2059
    die "$(printf "$MSG_REMOTE_DOCKER_REFUSED_FMT" "$safe_endpoint")" 1
  fi
}

# Extract a Colima profile name from DOCKER_HOST when it points at Colima.
colima_profile_from_docker_host() {
  local host="$1"
  if [[ "$host" =~ (^|/)\.?colima/([^/]+)/docker\.sock ]]; then
    printf '%s' "${BASH_REMATCH[2]}"
    return 0
  fi
  if [[ "$host" == *colima* ]]; then
    printf 'default'
    return 0
  fi
  return 1
}

# Print the active Colima profile name ("default" or "<profile>") and return 0
# when macOS is talking to a Colima Docker daemon. Returns 1 for Linux, WSL2,
# Docker Desktop, OrbStack, Rancher Desktop, Lima, Finch, or remote daemons.
colima_active_profile() {
  local os="$1"
  [[ "$os" == "macos" ]] || return 1
  command -v colima >/dev/null 2>&1 || return 1

  local docker_os docker_name docker_ctx docker_endpoint profile=""
  docker_os="$(run_docker info --format '{{.OperatingSystem}}' 2>/dev/null || true)"
  case "$docker_os" in
    *"Docker Desktop"*|*"OrbStack"*|*"Rancher Desktop"*) return 1 ;;
  esac

  docker_endpoint="$(resolve_docker_endpoint)"

  # DOCKER_HOST overrides the active Docker context, so check it first when set.
  if [[ -n "${DOCKER_HOST:-}" ]]; then
    docker_name="$(run_docker info --format '{{.Name}}' 2>/dev/null || true)"
    if profile="$(colima_profile_from_name "$docker_name")"; then
      printf '%s' "$profile"
      return 0
    fi
    if profile="$(colima_profile_from_docker_host "$docker_endpoint")"; then
      printf '%s' "$profile"
      return 0
    fi
    return 1
  fi

  docker_ctx="$(run_docker context show 2>/dev/null || true)"
  if profile="$(colima_profile_from_name "$docker_ctx")"; then
    printf '%s' "$profile"
    return 0
  fi

  # For default, empty, or other contexts, require positive proof from the daemon name
  # or a Colima socket path in the active context's endpoint.
  docker_name="$(run_docker info --format '{{.Name}}' 2>/dev/null || true)"
  if profile="$(colima_profile_from_name "$docker_name")"; then
    printf '%s' "$profile"
    return 0
  fi
  if [[ -n "$docker_endpoint" ]] && profile="$(colima_profile_from_docker_host "$docker_endpoint")"; then
    printf '%s' "$profile"
    return 0
  fi
  return 1
}

# On macOS with Colima, a VM that has been running across Mac sleep can lose its
# host port forward while containers inside the VM keep serving. Probe the host
# port briefly after `docker compose up -d`; probing "/" hits Traefik/static UI
# (independent of gateway warm-up latency) and any HTTP status proves the forward
# works. If nothing answers while traefik is running, stop with plain instructions
# rather than hanging in smoke.
check_colima_host_port() {
  local os="$1"
  local install_dir="$2"
  local http_port="$3"
  local colima_profile=""

  colima_profile="$(colima_active_profile "$os")" || return 0

  local wait_s="${ARC_INSTALL_COLIMA_PORT_WAIT_S:-10}"
  if [[ ! "$wait_s" =~ ^[0-9]+$ ]]; then
    wait_s=10
  fi

  local deadline=$((SECONDS + wait_s))
  local http_code=""
  while :; do
    http_code="$(curl --noproxy '*' -sS --max-time 5 -o /dev/null -w '%{http_code}' "http://localhost:${http_port}/" 2>/dev/null || true)"
    if [[ "$http_code" =~ ^[1-5][0-9][0-9]$ ]]; then
      return 0
    fi
    if (( SECONDS >= deadline )); then
      break
    fi
    sleep 1
  done

  local running_services=""
  running_services="$(
    if cd "$install_dir" 2>/dev/null; then
      run_docker compose ps --services --status running 2>/dev/null || true
    fi
  )"
  if grep -qx "traefik" <<< "$running_services"; then
    local restart_cmd="colima restart"
    if [[ -n "$colima_profile" && "$colima_profile" != "default" ]]; then
      restart_cmd="colima restart ${colima_profile}"
    fi
    # shellcheck disable=SC2059
    die "$(printf "$MSG_COLIMA_PORT_FORWARD_FAILED_FMT" "$http_port" "$install_dir" "$restart_cmd" "$install_dir")" 1
  fi
}

# ============================================================================
# VERSION RESOLUTION AND DEPLOY FILE DOWNLOAD
# ============================================================================

resolve_latest_github_release() {
  local api_base="${OPT_API_BASE_URL:-$API_BASE_URL}"
  api_base="${api_base%/}"
  local api_url="${api_base}/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest"
  local json tag
  json="$(curl_fetch "$api_url" --max-time 15 -H 'Accept: application/vnd.github+json' 2>/dev/null || true)"
  tag="$(printf '%s' "$json" | awk -F'"' '/"tag_name"/ && !found { for (i=1; i<NF; i++) if ($i == "tag_name") { print $(i+2); found=1; break } }')"
  if [[ -z "$tag" ]]; then
    return 1
  fi
  normalize_version "$tag"
}

resolve_target_version() {
  if [[ -n "$OPT_VERSION" ]]; then
    normalize_version "$OPT_VERSION"
    return 0
  fi
  if [[ -n "${ARC_VERSION:-}" ]]; then
    normalize_version "$ARC_VERSION"
    return 0
  fi
  if [[ -n "$OPT_TARBALL_URL" ]]; then
    # Version will be read from extracted versions.env after download.
    printf ''
    return 0
  fi
  local resolved rc=0
  resolved="$(resolve_latest_github_release)" || rc=$?
  if (( rc == 0 )); then
    printf '%s' "$resolved"
    return 0
  fi
  if (( rc == 2 )); then
    exit 2
  fi
  die "$MSG_RELEASE_LOOKUP_FAILED" 1
}

fetch_deploy_files() {
  local version="$1"
  local install_dir="$2"
  local tarball_url="$OPT_TARBALL_URL"
  if [[ -z "$tarball_url" ]]; then
    local rel_base="${OPT_RELEASE_BASE_URL:-$RELEASE_BASE_URL}"
    rel_base="${rel_base%/}"
    tarball_url="${rel_base}/${REPO_OWNER}/${REPO_NAME}/archive/refs/tags/v${version}.tar.gz"
  fi

  if (( OPT_DRY_RUN == 1 )); then
    printf '[dry-run] download %q and extract deploy/ into %q\n' "$tarball_url" "$install_dir"
    return 0
  fi

  local archive_file="${TMP_WORK_DIR}/release.tar.gz"
  local extract_dir="${TMP_WORK_DIR}/extract"
  mkdir -p "$extract_dir" "$install_dir"

  curl_fetch "$tarball_url" -o "$archive_file"

  local deploy_prefix
  deploy_prefix="$(tar -tzf "$archive_file" | awk -F/ '
    !found && $1 == "deploy" { print "deploy"; found=1 }
    !found && $2 == "deploy" { print $1 "/deploy"; found=1 }
  ')"
  if [[ -z "$deploy_prefix" ]]; then
    die "Release archive did not contain a deploy/ directory." 1
  fi

  tar -xzf "$archive_file" -C "$extract_dir" "$deploy_prefix"

  local src_dir="${extract_dir}/${deploy_prefix}"
  if [[ ! -f "${src_dir}/docker-compose.yml" ]]; then
    die "Release archive deploy/ directory is missing docker-compose.yml." 1
  fi

  # Copy versions.env first so even a mid-unpack interruption marks an Arc folder,
  # then copy all deploy files except .env (never overwrite an existing .env).
  if [[ -f "${src_dir}/versions.env" ]]; then
    cp -f "${src_dir}/versions.env" "${install_dir}/versions.env"
  fi
  (
    cd "$src_dir"
    tar -cf - --exclude='./.env' --exclude='.env' .
  ) | (
    cd "$install_dir"
    tar -xf -
  )

  for script in install.sh upgrade.sh restore.sh smoke-check.sh; do
    if [[ -f "${install_dir}/${script}" ]]; then
      chmod +x "${install_dir}/${script}"
    fi
  done
}

# ============================================================================
# ENV CONFIGURATION
# ============================================================================

extract_port_from_url() {
  local url="$1"
  local hostport="${url#*://}"
  hostport="${hostport%%/*}"
  if [[ "$hostport" == *:* ]]; then
    local candidate="${hostport##*:}"
    if [[ "$candidate" =~ ^[0-9]+$ ]]; then
      printf '%s' "$candidate"
      return 0
    fi
  fi
  printf '8080'
}

generate_hex_secret() {
  openssl rand -hex 32
}

generate_fold_token() {
  local prefix raw secret
  prefix="$(openssl rand -hex 4)"
  raw="$(openssl rand -base64 48 | tr -dc 'A-Za-z0-9')"
  secret="${raw:0:32}"
  printf 'fold_%s_%s' "$prefix" "$secret"
}

# An Ollama base URL: http(s)://host[:port][/path], with nothing .env or a shell could misread.
valid_ollama_url() {
  [[ "$1" =~ ^https?://[A-Za-z0-9._~:@%/-]+$ ]]
}

# Fold's embedding provider: exactly one, always. Sets FOLD_EMBED_VAR (the .env
# name Fold reads: GOOGLE_API_KEY, OPENROUTER_API_KEY or OLLAMA_URL) and
# FOLD_EMBED_VALUE. Keys are read from a file or hidden input, never from the
# command line, and never printed. OpenAI is not offered: Fold would also turn
# the same key on as an LLM with no switch to stop it, and OpenRouter serves the
# same embedding model.
FOLD_EMBED_VAR=""
FOLD_EMBED_VALUE=""

# Reads an API key file into FOLD_EMBED_VALUE, or stops.
read_fold_key_file() {
  local path="$1"
  # shellcheck disable=SC2059
  [[ -r "$path" && ! -d "$path" ]] || die "$(printf "$MSG_FOLD_EMBEDDING_KEY_FILE_UNREADABLE_FMT" "$path")" 2
  # Same as a typed key: an API key holds no whitespace, so drop all of it.
  FOLD_EMBED_VALUE="$(tr -d '[:space:]' < "$path")"
  # shellcheck disable=SC2059
  [[ -n "$FOLD_EMBED_VALUE" ]] || die "$(printf "$MSG_FOLD_EMBEDDING_KEY_FILE_EMPTY_FMT" "$path")" 2
}

# The provider from flags, if one was given. Runs before any change, so a bad
# key file stops the install with nothing done.
fold_embedding_from_flags() {
  if [[ -n "$OPT_FOLD_OLLAMA_URL" ]]; then
    FOLD_EMBED_VAR="OLLAMA_URL"
    FOLD_EMBED_VALUE="${OPT_FOLD_OLLAMA_URL%/}"
  elif [[ -n "$OPT_FOLD_GEMINI_KEY_FILE" ]]; then
    FOLD_EMBED_VAR="GOOGLE_API_KEY"
    read_fold_key_file "$OPT_FOLD_GEMINI_KEY_FILE"
  elif [[ -n "$OPT_FOLD_OPENROUTER_KEY_FILE" ]]; then
    FOLD_EMBED_VAR="OPENROUTER_API_KEY"
    read_fold_key_file "$OPT_FOLD_OPENROUTER_KEY_FILE"
  fi
}

# Asks for a key until one is given (hidden input), stopping after 3 empty answers.
prompt_fold_key() {
  local prompt="$1"
  local key_input=""
  local attempts=0
  while :; do
    prompt_line "$prompt" key_input 1
    key_input="${key_input//[[:space:]]/}"
    if [[ -n "$key_input" ]]; then
      FOLD_EMBED_VALUE="$key_input"
      return 0
    fi
    attempts=$((attempts + 1))
    if (( attempts >= 3 )); then
      die "$MSG_PROMPT_TOO_MANY_INVALID" 2
    fi
    printf '%s\n' "$MSG_FOLD_KEY_EMPTY"
  done
}

# Prints to the person running the installer, whether stdin is a terminal or the script.
say_to_tty() {
  if [[ -t 0 ]]; then
    printf '%s\n' "$1"
  else
    printf '%s\n' "$1" > /dev/tty 2>/dev/null || die "$MSG_PROMPT_EOF" 2
  fi
}

# Always asks when no flag chose one; there is no skip.
choose_fold_embedding() {
  [[ -n "$FOLD_EMBED_VAR" ]] && return 0
  # Unattended runs without a flag were stopped before any change.
  can_prompt || die "$MSG_FOLD_EMBEDDING_MISSING" 2

  local choice="" url_input=""
  local attempts=0 url_attempts=0
  say_to_tty "$MSG_PROMPT_FOLD_EMBEDDING"
  while :; do
    prompt_line "$MSG_PROMPT_FOLD_EMBEDDING_CHOICE" choice 0
    choice="${choice//[[:space:]]/}"
    case "$choice" in
      1)
        say_to_tty "$MSG_FOLD_GEMINI_STEPS"
        FOLD_EMBED_VAR="GOOGLE_API_KEY"
        prompt_fold_key "$MSG_PROMPT_FOLD_GEMINI_KEY"
        return 0
        ;;
      2)
        FOLD_EMBED_VAR="OPENROUTER_API_KEY"
        prompt_fold_key "$MSG_PROMPT_FOLD_OPENROUTER_KEY"
        return 0
        ;;
      3)
        say_to_tty "$MSG_FOLD_OLLAMA_NOTE"
        url_attempts=0
        while :; do
          prompt_line "$MSG_PROMPT_FOLD_OLLAMA_URL" url_input 0
          url_input="${url_input//[[:space:]]/}"
          [[ -n "$url_input" ]] || url_input="http://host.docker.internal:11434"
          if valid_ollama_url "$url_input"; then
            FOLD_EMBED_VAR="OLLAMA_URL"
            FOLD_EMBED_VALUE="${url_input%/}"
            return 0
          fi
          # shellcheck disable=SC2059
          printf "$MSG_FOLD_OLLAMA_URL_INVALID_FMT\n" "$url_input"
          url_attempts=$((url_attempts + 1))
          if (( url_attempts >= 3 )); then
            die "$MSG_PROMPT_TOO_MANY_INVALID" 2
          fi
        done
        ;;
      *)
        attempts=$((attempts + 1))
        if (( attempts >= 3 )); then
          die "$MSG_PROMPT_TOO_MANY_INVALID" 2
        fi
        printf '%s\n' "$MSG_FOLD_EMBEDDING_CHOICE_INVALID"
        ;;
    esac
  done
}

# The provider's name for the summary line.
fold_embedding_label() {
  case "$FOLD_EMBED_VAR" in
    GOOGLE_API_KEY) printf 'Google Gemini' ;;
    OPENROUTER_API_KEY) printf 'OpenRouter' ;;
    OLLAMA_URL) printf 'your Ollama at %s' "$FOLD_EMBED_VALUE" ;;
  esac
}

# Non-fatal: is the chosen Ollama answering? Checked from the host, so the
# containers' host.docker.internal alias is tried as localhost.
check_fold_ollama() {
  local url="$1"
  local host_url="$url"
  [[ "${ARC_IN_CONTAINER:-0}" == "1" ]] || host_url="${url/:\/\/host.docker.internal/://127.0.0.1}"
  # shellcheck disable=SC2059
  printf "$MSG_FOLD_OLLAMA_CHECK_FMT\n" "$url"
  if (( OPT_DRY_RUN == 1 )); then
    printf '[dry-run] curl -fsS --max-time 5 %q\n' "${host_url}/api/tags"
    return 0
  fi
  if ! curl -fsS --max-time 5 -o /dev/null "${host_url}/api/tags" 2>/dev/null; then
    # shellcheck disable=SC2059
    printf "$MSG_FOLD_OLLAMA_UNREACHABLE_FMT\n" "$url"
  fi
  return 0
}

write_env_file() {
  local install_dir="$1"
  local version="$2"
  local username="$3"
  local password="$4"
  local public_url="$5"
  local http_port="$6"
  local with_voice="$7"

  local fold_version="$DEFAULT_FOLD_VERSION"
  local qdrant_image="$DEFAULT_QDRANT_IMAGE"
  local traefik_image="$DEFAULT_TRAEFIK_IMAGE"

  if [[ -f "${install_dir}/versions.env" ]]; then
    local v
    v="$(read_env_value "${install_dir}/versions.env" "FOLD_VERSION" || true)"
    if [[ -n "$v" ]]; then
      fold_version="$(normalize_version "$v")"
    fi
    v="$(read_env_value "${install_dir}/versions.env" "QDRANT_IMAGE" || true)"
    [[ -n "$v" ]] && qdrant_image="$v"
    v="$(read_env_value "${install_dir}/versions.env" "TRAEFIK_IMAGE" || true)"
    [[ -n "$v" ]] && traefik_image="$v"
  fi

  # Fold and qdrant have no profile: they are part of Arc and always start.
  local profiles=()
  if [[ "$with_voice" == "1" ]]; then
    profiles+=("voice-bot")
  fi
  local compose_profiles=""
  if (( ${#profiles[@]} > 0 )); then
    local IFS=,
    compose_profiles="${profiles[*]}"
  fi

  if (( OPT_DRY_RUN == 1 )); then
    printf '[dry-run] write %q (mode 600): ARC_VERSION=%s TRAEFIK_IMAGE=%s COMPOSE_PROFILES=%q PLAYER_ONE_SEED_USERNAME=%q PLAYER_ONE_PUBLIC_URL=%q HTTP_PORT=%s' \
      "${install_dir}/.env" "$version" "$traefik_image" "$compose_profiles" "$username" "$public_url" "$http_port"
    printf ' FOLD_VERSION=%s QDRANT_IMAGE=%s' "$fold_version" "$qdrant_image"
    if [[ "$FOLD_EMBED_VAR" == "OLLAMA_URL" ]]; then
      printf ' OLLAMA_URL=%q' "$FOLD_EMBED_VALUE"
    else
      printf ' %s=<set, not shown>' "$FOLD_EMBED_VAR"
    fi
    printf '\n'
    return 0
  fi

  local gw_token internal_secret search_key fold_token
  gw_token="$(generate_hex_secret)" # secret-scan-ok: generated at runtime via openssl
  internal_secret="$(generate_hex_secret)" # secret-scan-ok: generated at runtime via openssl
  search_key="$(generate_hex_secret)" # secret-scan-ok: generated at runtime via openssl
  fold_token="$(generate_fold_token)" # secret-scan-ok: generated at runtime via openssl

  local env_file="${install_dir}/.env"
  # Write a private temp file in the same folder, then rename it into place: a
  # failed write never leaves a partial .env, and secrets never touch a file
  # that was not created 0600 by this run.
  TMP_ENV_FILE="$(umask 077 && mktemp "${install_dir}/.env.tmp.XXXXXX")"
  (
    umask 077
    {
      printf '# Generated by Arc installer (v%s)\n' "$version"
      printf '# Keep this file private (mode 600): it contains instance secrets.\n\n'
      printf 'ARC_VERSION=%s\n' "$(format_env_value "$version")"
      printf 'TRAEFIK_IMAGE=%s\n' "$(format_env_value "$traefik_image")"
      if [[ -n "$compose_profiles" ]]; then
        printf 'COMPOSE_PROFILES=%s\n' "$(format_env_value "$compose_profiles")"
      fi
      printf '\n'
      printf 'PLAYER_ONE_GATEWAY_TOKEN=%s\n' "$(format_env_value "$gw_token")"
      printf 'PLAYER_ONE_INTERNAL_SECRET=%s\n' "$(format_env_value "$internal_secret")"
      printf 'PLAYER_ONE_SEED_USERNAME=%s\n' "$(format_env_value "$username")"
      printf 'PLAYER_ONE_SEED_PASSWORD=%s\n' "$(format_env_value "$password")"
      printf 'PLAYER_ONE_PUBLIC_URL=%s\n' "$(format_env_value "$public_url")"
      printf 'HTTP_PORT=%s\n' "$(format_env_value "$http_port")"
      printf 'SEARCH_INDEXER_API_KEY=%s\n' "$(format_env_value "$search_key")"
      printf '\n# Fold Community: Arc'"'"'s memory search\n'
      printf 'FOLD_URL=http://fold:3030\n'
      printf 'FOLD_TOKEN=%s\n' "$(format_env_value "$fold_token")"
      printf 'FOLD_VERSION=%s\n' "$(format_env_value "$fold_version")"
      printf 'QDRANT_IMAGE=%s\n' "$(format_env_value "$qdrant_image")"
      printf '# Fold'"'"'s embedding provider (exactly one). Changing it later needs a reindex.\n'
      case "$FOLD_EMBED_VAR" in
        GOOGLE_API_KEY) printf '# Google Gemini (sends your text to Google)\n' ;;
        OPENROUTER_API_KEY) printf '# OpenRouter (sends your text to OpenRouter)\n' ;;
        OLLAMA_URL) printf '# Your own Ollama (needs: ollama pull nomic-embed-text)\n' ;;
      esac
      printf '%s=%s\n' "$FOLD_EMBED_VAR" "$(format_env_value "$FOLD_EMBED_VALUE")"
      if [[ "$with_voice" == "1" ]]; then
        printf '\n# Real-time voice bot\n'
        printf 'VOICE_BOT_URL=ws://voice-bot:7860/tunnel\n'
        printf 'VOICE_BOT_PUBLIC_URL=%s\n' "$(format_env_value "${public_url}/voice-bot")"
      fi
    } > "$TMP_ENV_FILE"
  )
  chmod 600 "$TMP_ENV_FILE"
  mv -f "$TMP_ENV_FILE" "$env_file"
  TMP_ENV_FILE=""
}

# ============================================================================
# ARGUMENT PARSING
# ============================================================================

parse_args() {
  while (( $# > 0 )); do
    case "$1" in
      --version)
        [[ $# -ge 2 ]] || die "Missing value for --version" 2
        OPT_VERSION="$2"
        shift 2
        ;;
      --dir)
        [[ $# -ge 2 ]] || die "Missing value for --dir" 2
        OPT_DIR="$2"
        OPT_DIR_SET=1
        shift 2
        ;;
      --username)
        [[ $# -ge 2 ]] || die "Missing value for --username" 2
        OPT_USERNAME="$2"
        OPT_USERNAME_SET=1
        shift 2
        ;;
      --password)
        [[ $# -ge 2 ]] || die "Missing value for --password" 2
        OPT_PASSWORD="$2"
        shift 2
        ;;
      --password-file)
        [[ $# -ge 2 ]] || die "Missing value for --password-file" 2
        OPT_PASSWORD_FILE="$2"
        shift 2
        ;;
      --url)
        [[ $# -ge 2 ]] || die "Missing value for --url" 2
        OPT_URL="$2"
        OPT_URL_SET=1
        shift 2
        ;;
      --port)
        [[ $# -ge 2 ]] || die "Missing value for --port" 2
        OPT_PORT="$2"
        shift 2
        ;;
      --with-fold)
        # Fold is always installed; kept so older install commands still run.
        shift
        ;;
      --no-fold)
        die "$MSG_FOLD_REQUIRED" 2
        ;;
      --fold-ollama-url)
        [[ $# -ge 2 ]] || die "Missing value for --fold-ollama-url" 2
        OPT_FOLD_OLLAMA_URL="$2"
        OPT_FOLD_PROVIDER_FLAGS=$((OPT_FOLD_PROVIDER_FLAGS + 1))
        shift 2
        ;;
      --fold-gemini-key-file|--fold-embedding-key-file)
        [[ $# -ge 2 ]] || die "Missing value for $1" 2
        OPT_FOLD_GEMINI_KEY_FILE="$2"
        OPT_FOLD_PROVIDER_FLAGS=$((OPT_FOLD_PROVIDER_FLAGS + 1))
        shift 2
        ;;
      --fold-openrouter-key-file)
        [[ $# -ge 2 ]] || die "Missing value for --fold-openrouter-key-file" 2
        OPT_FOLD_OPENROUTER_KEY_FILE="$2"
        OPT_FOLD_PROVIDER_FLAGS=$((OPT_FOLD_PROVIDER_FLAGS + 1))
        shift 2
        ;;
      --with-voice)
        OPT_WITH_VOICE="1"
        shift
        ;;
      --no-voice)
        OPT_WITH_VOICE="0"
        shift
        ;;
      --install-docker)
        OPT_INSTALL_DOCKER=1
        shift
        ;;
      --colima-memory)
        [[ $# -ge 2 ]] || die "Missing value for --colima-memory" 2
        OPT_COLIMA_MEMORY="$2"
        shift 2
        ;;
      --colima-cpus)
        [[ $# -ge 2 ]] || die "Missing value for --colima-cpus" 2
        OPT_COLIMA_CPUS="$2"
        shift 2
        ;;
      --upgrade)
        OPT_UPGRADE=1
        if [[ $# -ge 2 && "$2" != --* ]]; then
          OPT_UPGRADE_VERSION="$2"
          shift 2
        else
          shift
        fi
        ;;
      --non-interactive|-y)
        OPT_NON_INTERACTIVE=1
        shift
        ;;
      --skip-smoke)
        OPT_SKIP_SMOKE=1
        shift
        ;;
      --force-preflight)
        OPT_FORCE_PREFLIGHT=1
        shift
        ;;
      --allow-remote-docker)
        OPT_ALLOW_REMOTE_DOCKER=1
        shift
        ;;
      --dry-run)
        OPT_DRY_RUN=1
        shift
        ;;
      --os)
        [[ $# -ge 2 ]] || die "Missing value for --os" 2
        OPT_OS_OVERRIDE="$2"
        shift 2
        ;;
      --api-base-url)
        [[ $# -ge 2 ]] || die "Missing value for --api-base-url" 2
        OPT_API_BASE_URL="$2"
        shift 2
        ;;
      --release-base-url)
        [[ $# -ge 2 ]] || die "Missing value for --release-base-url" 2
        OPT_RELEASE_BASE_URL="$2"
        shift 2
        ;;
      --tarball-url)
        [[ $# -ge 2 ]] || die "Missing value for --tarball-url" 2
        OPT_TARBALL_URL="$2"
        shift 2
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "Unknown option: $1 (run install.sh --help)" 2
        ;;
    esac
  done

  if [[ -n "$OPT_OS_OVERRIDE" && "$OPT_DRY_RUN" != "1" ]]; then
    die "Error: --os may only be used together with --dry-run." 2
  fi
  if (( OPT_FOLD_PROVIDER_FLAGS > 1 )); then
    die "$MSG_FOLD_EMBEDDING_BOTH" 2
  fi
  if [[ -n "$OPT_FOLD_OLLAMA_URL" ]]; then
    # shellcheck disable=SC2059
    valid_ollama_url "$OPT_FOLD_OLLAMA_URL" || die "$(printf "$MSG_FOLD_OLLAMA_URL_INVALID_FMT" "$OPT_FOLD_OLLAMA_URL")" 2
  fi
  if [[ -n "$OPT_OS_OVERRIDE" ]]; then
    case "$OPT_OS_OVERRIDE" in
      linux|macos|wsl2|windows) ;;
      *) die "Error: invalid --os value \"$OPT_OS_OVERRIDE\" (expected linux, macos, wsl2, or windows)." 2 ;;
    esac
  fi
}

# ============================================================================
# MAIN
# ============================================================================

main() {
  parse_args "$@"
  TMP_WORK_DIR="$(mktemp -d)"

  # 1. Detect OS and refuse native Windows cleanly before doing anything else.
  local os arch
  os="$(detect_os)"
  arch="$(detect_arch)"
  if [[ "$os" == "windows" ]]; then
    die "$MSG_NATIVE_WINDOWS_REFUSED" 1
  fi
  if [[ "$os" == "unknown" ]]; then
    die "Unsupported operating system: $(uname -s 2>/dev/null || echo unknown)." 1
  fi

  # 2. Resolve target version (rejects "latest" immediately).
  local target_version
  if (( OPT_UPGRADE == 1 )) && [[ -n "$OPT_UPGRADE_VERSION" ]]; then
    target_version="$(normalize_version "$OPT_UPGRADE_VERSION")"
  else
    target_version="$(resolve_target_version)"
  fi

  if [[ -n "$target_version" ]]; then
    # shellcheck disable=SC2059
    printf "$MSG_BANNER_FMT\n\n" "$target_version" "$target_version"
  fi

  # 3. Resolve install directory.
  local install_dir="${OPT_DIR:-$DEFAULT_INSTALL_DIR}"
  if (( OPT_DIR_SET == 0 && OPT_UPGRADE == 0 )) && can_prompt; then
    local dir_input=""
    prompt_line "$MSG_PROMPT_DIR" dir_input 0
    if [[ -n "$dir_input" ]]; then
      install_dir="${dir_input/#\~/$HOME}"
    fi
  fi
  install_dir="${install_dir/#\~/$HOME}"

  # 4. Idempotency check: never overwrite an existing .env.
  if [[ -f "${install_dir}/.env" ]]; then
    local current_ver
    current_ver="$(read_env_value "${install_dir}/.env" "ARC_VERSION" || echo "unknown")"
    current_ver="${current_ver#v}"

    if (( OPT_UPGRADE == 1 )); then
      local upgrade_target="${target_version:-}"
      [[ -n "$upgrade_target" ]] || die "Pass a target version to --upgrade (for example --upgrade <version>)." 2
      local upgrade_args=("v${upgrade_target}" "--dir" "$install_dir")
      (( OPT_DRY_RUN == 1 )) && upgrade_args+=("--dry-run")
      (( OPT_SKIP_SMOKE == 1 )) && upgrade_args+=("--skip-smoke")
      if (( OPT_ALLOW_REMOTE_DOCKER == 1 )); then
        if grep -q -- --allow-remote-docker "${install_dir}/upgrade.sh" 2>/dev/null; then
          upgrade_args+=("--allow-remote-docker")
        else
          printf '%s\n' "$MSG_UPGRADE_REMOTE_CHECK_NEXT"
        fi
      fi
      [[ -n "$OPT_TARBALL_URL" ]] && upgrade_args+=("--tarball-url" "$OPT_TARBALL_URL")
      [[ -n "$OPT_FOLD_GEMINI_KEY_FILE" ]] && upgrade_args+=("--fold-gemini-key-file" "$OPT_FOLD_GEMINI_KEY_FILE")
      [[ -n "$OPT_FOLD_OPENROUTER_KEY_FILE" ]] && upgrade_args+=("--fold-openrouter-key-file" "$OPT_FOLD_OPENROUTER_KEY_FILE")
      [[ -n "$OPT_FOLD_OLLAMA_URL" ]] && upgrade_args+=("--fold-ollama-url" "$OPT_FOLD_OLLAMA_URL")
      cleanup
      exec "${install_dir}/upgrade.sh" "${upgrade_args[@]}"
    fi

    # shellcheck disable=SC2059
    printf "$MSG_ALREADY_INSTALLED_FMT\n" "$install_dir" "$current_ver"

    if [[ -n "$target_version" && "$current_ver" != "unknown" ]] && [[ "$(semver_cmp "$target_version" "$current_ver")" == "1" ]]; then
      if can_prompt && [[ -x "${install_dir}/upgrade.sh" ]]; then
        local upgrade_prompt upgrade_eof_msg
        # shellcheck disable=SC2059
        upgrade_prompt="$(printf "$MSG_ALREADY_INSTALLED_NEWER_PROMPT_FMT" "$current_ver" "$target_version")"
        # shellcheck disable=SC2059
        upgrade_eof_msg="$(printf "$MSG_UPGRADE_PROMPT_EOF_FMT" "$install_dir" "$target_version")"
        if prompt_yes_no "$upgrade_prompt" "y" "$upgrade_eof_msg"; then
          local upgrade_args=("v${target_version}" "--dir" "$install_dir")
          (( OPT_DRY_RUN == 1 )) && upgrade_args+=("--dry-run")
          (( OPT_SKIP_SMOKE == 1 )) && upgrade_args+=("--skip-smoke")
          if (( OPT_ALLOW_REMOTE_DOCKER == 1 )); then
            if grep -q -- --allow-remote-docker "${install_dir}/upgrade.sh" 2>/dev/null; then
              upgrade_args+=("--allow-remote-docker")
            else
              printf '%s\n' "$MSG_UPGRADE_REMOTE_CHECK_NEXT"
            fi
          fi
          [[ -n "$OPT_TARBALL_URL" ]] && upgrade_args+=("--tarball-url" "$OPT_TARBALL_URL")
          [[ -n "$OPT_FOLD_GEMINI_KEY_FILE" ]] && upgrade_args+=("--fold-gemini-key-file" "$OPT_FOLD_GEMINI_KEY_FILE")
          [[ -n "$OPT_FOLD_OPENROUTER_KEY_FILE" ]] && upgrade_args+=("--fold-openrouter-key-file" "$OPT_FOLD_OPENROUTER_KEY_FILE")
          [[ -n "$OPT_FOLD_OLLAMA_URL" ]] && upgrade_args+=("--fold-ollama-url" "$OPT_FOLD_OLLAMA_URL")
          exec "${install_dir}/upgrade.sh" "${upgrade_args[@]}"
        fi
      fi
    fi

    if [[ "${ARC_IN_CONTAINER:-0}" == "1" ]]; then
      printf 'To upgrade an existing installation, run:\n  cd "%s"\n  .\\upgrade.cmd v%s\n' \
        "${ARC_HOST_DIR:-$install_dir}" "${target_version:-<version>}"
    else
      # shellcheck disable=SC2059
      printf "$MSG_ALREADY_INSTALLED_UPGRADE_HINT_FMT\n" "$install_dir" "${target_version:-<version>}"
    fi
    exit 0
  fi

  if (( OPT_UPGRADE == 1 )); then
    die "No existing Arc installation found in ${install_dir} (missing .env)." 1
  fi

  # Fail fast before touching disk or Docker if no terminal is attached and no password was given.
  if ! can_prompt && [[ -z "$OPT_PASSWORD" && -z "$OPT_PASSWORD_FILE" && -z "${PLAYER_ONE_SEED_PASSWORD:-}" ]]; then
    if ! (( OPT_DRY_RUN == 1 && OPT_NON_INTERACTIVE == 1 )); then
      die "$MSG_NO_TTY" 2
    fi
  fi

  # Arc's memory search needs an embedding provider. Read a flag's key file now,
  # and stop an unattended run that has none, before anything is changed.
  fold_embedding_from_flags
  if [[ -z "$FOLD_EMBED_VAR" ]] && ! can_prompt; then
    die "$MSG_FOLD_EMBEDDING_MISSING" 2
  fi

  # Refuse a remote Docker endpoint before preflight, Docker setup, or downloading.
  check_remote_docker

  # 5. Preflight checks (RAM, disk, tools) before installing Docker or downloading.
  run_preflight "$os" "$install_dir"

  # 6. Docker and Compose v2 setup (asks first).
  ensure_docker "$os" "$arch"
  check_docker_floor "$os"

  # 6b. Refuse a second Arc installation on the same machine before downloading or writing files.
  check_existing_arc_project "$install_dir"

  # 7. Download deploy/ at the pinned release tag.
  if [[ -n "$target_version" ]]; then
    # shellcheck disable=SC2059
    printf "$MSG_STEP_DOWNLOAD_FMT\n" "$target_version"
  fi
  fetch_deploy_files "$target_version" "$install_dir"

  # If --tarball-url was used without --version, read pinned ARC_VERSION from versions.env.
  if [[ -z "$target_version" ]]; then
    local extracted_ver
    extracted_ver="$(read_env_value "${install_dir}/versions.env" "ARC_VERSION" || true)"
    [[ -n "$extracted_ver" ]] || die "Release archive versions.env is missing ARC_VERSION." 1
    target_version="$(normalize_version "$extracted_ver")"
    # shellcheck disable=SC2059
    printf "$MSG_BANNER_FMT\n\n" "$target_version" "$target_version"
  fi

  # 8. Collect operator login, URL, and optional profiles.
  local username="${OPT_USERNAME:-admin}"
  if (( OPT_USERNAME_SET == 0 )) && can_prompt; then
    local user_input=""
    prompt_line "$MSG_PROMPT_USERNAME" user_input 0
    [[ -n "$user_input" ]] && username="$user_input"
  fi

  local password="$OPT_PASSWORD"
  if [[ -z "$password" && -n "$OPT_PASSWORD_FILE" ]]; then
    [[ -r "$OPT_PASSWORD_FILE" ]] || die "Cannot read password file: ${OPT_PASSWORD_FILE}" 2
    password="$(tr -d '\r\n' < "$OPT_PASSWORD_FILE")"
  fi
  if [[ -z "$password" && -n "${PLAYER_ONE_SEED_PASSWORD:-}" ]]; then
    password="$PLAYER_ONE_SEED_PASSWORD"
  fi
  if [[ -z "$password" ]]; then
    if (( OPT_DRY_RUN == 1 && OPT_NON_INTERACTIVE == 1 )); then
      password="dry-run-placeholder"
    elif can_prompt; then
      local pw_attempts=0
      while :; do
        local pw1="" pw2=""
        prompt_line "$MSG_PROMPT_PASSWORD" pw1 1
        if [[ -z "$pw1" ]]; then
          pw_attempts=$((pw_attempts + 1))
          if (( pw_attempts >= 3 )); then
            die "$MSG_PROMPT_TOO_MANY_INVALID" 2
          fi
          printf '%s\n' "$MSG_PASSWORD_EMPTY"
          continue
        fi
        prompt_line "$MSG_PROMPT_PASSWORD_CONFIRM" pw2 1
        if [[ "$pw1" != "$pw2" ]]; then
          pw_attempts=$((pw_attempts + 1))
          if (( pw_attempts >= 3 )); then
            die "$MSG_PROMPT_TOO_MANY_INVALID" 2
          fi
          printf '%s\n' "$MSG_PASSWORD_MISMATCH"
          continue
        fi
        password="$pw1"
        break
      done
    else
      die "$MSG_NO_TTY" 2
    fi
  fi

  local public_url="${OPT_URL:-http://localhost:8080}"
  if (( OPT_URL_SET == 0 )) && can_prompt; then
    local url_input=""
    prompt_line "$MSG_PROMPT_URL" url_input 0
    [[ -n "$url_input" ]] && public_url="$url_input"
  fi
  public_url="${public_url%/}"

  local http_port="${OPT_PORT:-}"
  if [[ -z "$http_port" ]]; then
    http_port="$(extract_port_from_url "$public_url")"
  fi

  choose_fold_embedding

  local with_voice="$OPT_WITH_VOICE"
  if [[ -z "$with_voice" ]]; then
    if can_prompt; then
      if prompt_yes_no "$MSG_PROMPT_VOICE" "n"; then
        with_voice="1"
      else
        with_voice="0"
      fi
    else
      with_voice="0"
    fi
  fi

  # 9. Write .env (mode 600) with generated secrets and pinned versions.
  # shellcheck disable=SC2059
  printf "$MSG_STEP_WRITE_ENV_FMT\n" "$install_dir"
  write_env_file "$install_dir" "$target_version" "$username" "$password" "$public_url" "$http_port" "$with_voice"
  warn_shell_compose_vars "${install_dir}/.env"
  if [[ "$FOLD_EMBED_VAR" == "OLLAMA_URL" ]]; then
    check_fold_ollama "$FOLD_EMBED_VALUE"
  fi

  # 10. Pull images, start stack, and smoke-check.
  # shellcheck disable=SC2059
  printf "$MSG_STEP_PULL_FMT\n" "$target_version"
  if (( OPT_DRY_RUN == 1 )); then
    printf '[dry-run] (cd %q && docker compose pull)\n' "$install_dir"
    printf '%s\n' "$MSG_STEP_START"
    printf '[dry-run] (cd %q && docker compose up -d)\n' "$install_dir"
    if (( OPT_SKIP_SMOKE == 0 )); then
      printf '%s\n' "$MSG_STEP_SMOKE"
      printf '[dry-run] (cd %q && ./smoke-check.sh)\n' "$install_dir"
    fi
  else
    (
      cd "$install_dir"
      run_docker compose pull
    )
    printf '%s\n' "$MSG_STEP_START"
    (
      cd "$install_dir"
      run_docker compose up -d
    )
    if (( OPT_SKIP_SMOKE == 0 )); then
      check_colima_host_port "$os" "$install_dir" "$http_port"
      printf '%s\n' "$MSG_STEP_SMOKE"
      if ! (
        cd "$install_dir"
        SMOKE_USE_SUDO_DOCKER="$USE_SUDO_DOCKER" ./smoke-check.sh
      ); then
        # shellcheck disable=SC2059
        die "$(printf "$MSG_INSTALL_SMOKE_FAILED_FMT" "$install_dir" "$install_dir")" 1
      fi
    fi
  fi

  if [[ "${ARC_IN_CONTAINER:-0}" == "1" ]]; then
    printf '\nArc v%s is running at: %s\n\nNext steps:\n  1. Open %s and sign in as "%s".\n  2. Open Accounts and connect an AI model provider.\n  3. To upgrade later:\n       cd "%s"\n       .\\upgrade.cmd <new-version>\n  4. After a Windows restart: open Docker Desktop Settings > General and turn on\n     "Start Docker Desktop when you sign in to your computer". Arc starts again\n     only after somebody has signed in to Windows.\n' \
      "$target_version" "$public_url" "$public_url" "$username" "${ARC_HOST_DIR:-$install_dir}"
  else
    # shellcheck disable=SC2059
    printf "$MSG_SUCCESS_FMT\n" "$target_version" "$public_url" "$public_url" "$username" "$install_dir"
  fi
  # shellcheck disable=SC2059
  printf "\n$MSG_FOLD_SUMMARY_FMT\n" "$(fold_embedding_label)"
}

main "$@"
