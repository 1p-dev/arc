#!/usr/bin/env bash
# Self-hosted Arc one-step upgrade with optional full backup (Arc + Fold Community).
#
# Usage:
#   ./upgrade.sh <version> [--backup | --no-backup] [--restore <backup-dir>]
#   (add --fold-gemini-key-file <path>, --fold-openrouter-key-file <path> or
#   --fold-ollama-url <url> when this Arc has no embedding provider for Fold yet)
#
# Sends no telemetry. Refuses "latest". Refuses downgrades without --restore.

set -euo pipefail
# Never trace: a `bash -x upgrade.sh` would print an API key read from a key file.
set +x

# ============================================================================
# USER-FACING STRINGS (kept in one place for review and edits)
# ============================================================================

MSG_LATEST_REFUSED='Error: "latest" is not allowed. Pass a pinned release version, for example:
  ./upgrade.sh v4.2.0'

MSG_INVALID_VERSION_FMT='Error: invalid version "%s". Pass a release version such as v4.2.0 or 4.2.0.'

MSG_ALREADY_RUNNING_FMT='Arc is already running v%s. Nothing to do.
To re-pull and recreate containers anyway, pass --force.'

MSG_DOWNGRADE_REFUSED_FMT='Refusing to downgrade from v%s to v%s.
Database changes only go forward; going back needs a backup taken before you upgraded.

To roll back to v%s using an existing backup, run:
  ./upgrade.sh v%s --restore <backup-dir>
or:
  ./restore.sh <backup-dir>'

MSG_RESTORE_VERSION_MISMATCH_FMT='Refusing to restore: %s is from v%s, not v%s.
Pass a backup taken on v%s, or run ./restore.sh %s directly to restore v%s.'

MSG_HEADER_ARC_FMT='Arc upgrade: v%s -> v%s'

MSG_FOLD_EMBEDDING_MISSING_FMT='Error: this Arc has no embedding provider for its memory search (Fold), so the upgrade stops here. Nothing was changed.
Re-run with one:
  ./upgrade.sh %s --fold-gemini-key-file <path>   (a free key: https://aistudio.google.com/apikey)
  ./upgrade.sh %s --fold-openrouter-key-file <path>
  ./upgrade.sh %s --fold-ollama-url http://host.docker.internal:11434'
MSG_FOLD_EMBEDDING_BOTH='Choose one embedding provider for Fold: pass only one of --fold-gemini-key-file, --fold-openrouter-key-file or --fold-ollama-url.'
MSG_FOLD_EMBEDDING_KEY_FILE_UNREADABLE_FMT='Cannot read Fold embedding key file: %s'
MSG_FOLD_EMBEDDING_KEY_FILE_EMPTY_FMT='Fold embedding key file is empty: %s'
MSG_FOLD_OLLAMA_URL_INVALID_FMT='Invalid Ollama URL "%s": use http://host:port or https://host:port.'
MSG_FOLD_EMBEDDING_SWITCH_REFUSED_FMT='Error: this Arc'"'"'s Fold already uses %s for embeddings. Moving to another provider needs its index rebuilt, which upgrade.sh does not do. Nothing was changed.
To switch, follow README, "Changing the embedding provider". To keep %s, re-run without the provider flag (or pass a new key for the same provider).'

MSG_PREFLIGHT_RAM_FMT='Memory check failed: found %s GB RAM; Arc requires at least 8 GB.
No upgrade changes were applied. To continue anyway, re-run with --force-preflight.'
MSG_PREFLIGHT_DISK_FMT='Disk space check failed: found %s GB free in %s; Arc requires at least 15 GB.
No upgrade changes were applied. Free up space, or re-run with --force-preflight.'
MSG_HEADER_FOLD_FMT='Fold Community: %s -> %s'
MSG_RELEASE_NOTES_HEADER_FMT='Release notes for v%s:'
MSG_RELEASE_NOTES_FALLBACK_FMT='Could not fetch release notes from GitHub. See https://github.com/%s/%s/releases/tag/v%s'
MSG_FOLD_RELEASE_NOTES_FMT='Fold Community release notes: https://github.com/1p-dev/fold-community/blob/v%s/docs/releases/v%s.md'

MSG_BACKUP_OFFER_WITH_FOLD='Back up Arc (and Fold Community) data before upgrading? [Y/n]
Database changes only go forward; going back needs this backup.'

MSG_BACKUP_OFFER_ARC_ONLY='Back up Arc data before upgrading? [Y/n]
Database changes only go forward; going back needs this backup.'

MSG_BACKUP_SKIPPED_FMT='Skipping backup. Database changes only go forward; if this upgrade fails, going back to v%s will not be possible.'

MSG_BACKUP_STOPPING='Stopping Arc to take a consistent backup...'
MSG_BACKUP_COPYING_FMT='Backing up volumes and configuration to %s...'
MSG_BACKUP_VERIFYING='Verifying SHA-256 checksums...'
MSG_BACKUP_COMPLETE_FMT='Backup complete: %s'

MSG_BACKUP_SECRETS_WARNING='WARNING: This backup contains secrets (.env and your vault keyring).
Permissions have been set to 700/600. Keep this folder private and never share or commit it.'

MSG_CUSTOM_FOLD_PATH_REFUSED_FMT='Refusing to back up: %s is set to "%s" in .env, which is outside /data.
This script only backs up the named Docker volumes (fold-data at /data and qdrant-data). Back up that path manually or move it under /data before upgrading.'

MSG_OVERRIDE_FOLD_REFUSED_FMT='Refusing to back up: %s modifies the fold or qdrant service.
This script only backs up the named Docker volumes (fold-data at /data and qdrant-data). Back up any custom paths or bind mounts manually, or re-run with --no-backup.'

MSG_BACKUP_UNCLEAN_STOP_FMT='Backup aborted: container "%s" exited with code 137 (killed), so its data files cannot be trusted for a consistent backup.
Restarting your existing Arc v%s stack...
No upgrade changes were applied.'

MSG_PULL_FAILED_FMT='Upgrade stopped: failed to pull images for v%s.
Your running Arc v%s installation and data were not changed.'

MSG_BACKUP_FAILED_FMT='Backup failed before the upgrade began.
Restarting your existing Arc v%s stack...
No upgrade changes were applied. Fix the backup error (for example free disk space) and try again.'

MSG_UPGRADE_SUCCESS_FMT='Arc upgraded cleanly: v%s -> v%s
Open Arc at: %s'

MSG_UPGRADE_SUCCESS_BACKUP_LINE_FMT='Backup saved at: %s'

MSG_UPGRADE_FAIL_WITH_BACKUP_FMT='Upgrade to v%s failed: the smoke check did not pass.

To inspect the problem:
  cd %s
  docker compose ps
  docker compose logs --tail 100 gateway

To roll back to v%s using your backup:
  cd %s
  ./restore.sh %s'

MSG_UPGRADE_FAIL_NO_BACKUP_FMT='Upgrade to v%s failed: the smoke check did not pass.

No backup was taken before this upgrade. Database changes only go forward, so going back to v%s is not possible.

Inspect the logs to fix the installation forward:
  cd %s
  docker compose ps
  docker compose logs --tail 100 gateway
  ./smoke-check.sh'

MSG_UPGRADE_FAIL_ENV_BACKUP_FMT='Your previous .env was saved at: %s'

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

# ============================================================================
# DEFAULTS AND STATE
# ============================================================================

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_OWNER="${ARC_REPO_OWNER:-1p-dev}"
REPO_NAME="${ARC_REPO_NAME:-arc}"
DEFAULT_BACKUP_HELPER_IMAGE="alpine:3.21@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab"
# docker-compose.yml mounts one subpath of a volume into Fold (volume.subpath),
# which needs Engine API 1.45 (Engine 26.0) and Compose 2.26.0. Older Compose
# rejects the whole file, so this floor holds with or without Fold.
MIN_DOCKER_ENGINE="26.0.0"
MIN_DOCKER_COMPOSE="2.26.0"

OPT_TARGET_VERSION=""
OPT_BACKUP_MODE="prompt" # prompt | yes | no
OPT_RESTORE_DIR=""
OPT_BACKUP_PARENT=""
OPT_DIR="$SCRIPT_DIR"
OPT_TARBALL_URL=""
OPT_SKIP_SMOKE=0
OPT_FORCE=0
OPT_DRY_RUN=0
OPT_FORCE_PREFLIGHT=0
OPT_FOLD_OLLAMA_URL=""
OPT_FOLD_GEMINI_KEY_FILE=""
OPT_FOLD_OPENROUTER_KEY_FILE=""
OPT_FOLD_PROVIDER_FLAGS=0

# Same thresholds as install.sh.
MIN_RAM_MIB=7500
MIN_DISK_GIB=15

TMP_WORK_DIR=""
TMP_ENV_NEW=""

cleanup() {
  if [[ -n "${TMP_ENV_NEW:-}" && -e "$TMP_ENV_NEW" ]]; then
    rm -f "$TMP_ENV_NEW"
  fi
  if [[ -n "${TMP_WORK_DIR:-}" && -d "$TMP_WORK_DIR" ]]; then
    rm -rf "$TMP_WORK_DIR"
  fi
}
trap cleanup EXIT INT TERM

# ============================================================================
# HELPERS
# ============================================================================

usage() {
  cat <<'EOF'
Usage: ./upgrade.sh <version> [options]

Options:
  --backup                  Take a backup without prompting
  --no-backup               Skip the backup without prompting
  --restore <backup-dir>    Required to move to an older version (delegates to restore.sh)
  --backup-dir <dir>        Override backup parent directory (default: <install-dir>/backups)
  --dir <path>              Install directory (default: directory containing upgrade.sh)
  --tarball-url <url>       Override release tarball URL (for staging or tests)
  --skip-smoke              Skip ./smoke-check.sh after restart
  --force                   Allow re-applying the same version
  --force-preflight         Continue despite low RAM or disk
  --fold-gemini-key-file <path>
                            Give Fold (Arc's memory search) a Google Gemini API key
                            from file (free tier; sends your text to Google)
  --fold-openrouter-key-file <path>
                            Give Fold an OpenRouter API key from file
  --fold-ollama-url <url>   Give Fold your own Ollama (e.g. http://host.docker.internal:11434)
                            Needed once, when this Arc has no embedding provider yet.
  --dry-run                 Print steps without modifying the stack
  -h, --help                Show this help
EOF
}

die() {
  printf '%s\n' "$1" >&2
  exit "${2:-1}"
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

run_compose() {
  (
    unset "${COMPOSE_UNSET_VARS[@]}"
    docker compose "$@"
  )
}

# Extract the normalized key name from an env line (accepts optional leading "export ").
parse_env_key() {
  local raw_key="$1"
  raw_key="${raw_key#"${raw_key%%[![:space:]]*}"}"
  if [[ "$raw_key" =~ ^export[[:space:]]+(.+)$ ]]; then
    raw_key="${BASH_REMATCH[1]}"
  fi
  raw_key="${raw_key#"${raw_key%%[![:space:]]*}"}"
  raw_key="${raw_key%"${raw_key##*[![:space:]]}"}"
  printf '%s' "$raw_key"
}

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
      key="$(parse_env_key "${trimmed_line%%=*}")"
      val="${trimmed_line#*=}"
      if [[ "$key" == "$target_key" ]]; then
        if [[ "$val" == \'*\' && ${#val} -ge 2 ]]; then
          val="${val:1:${#val}-2}"
          val="${val//\\\'/\'}"
        elif [[ "$val" == \"*\" && ${#val} -ge 2 ]]; then
          val="${val:1:${#val}-2}"
          val="${val//\\\"/\"}"
          val="${val//\\\$/\$}"
          val="${val//\\\\/\\}"
        else
          # Unquoted value: strip inline comment (# preceded by whitespace, or leading #)
          # and trailing whitespace, matching compose-go's dotenv parser.
          local val_trimmed="${val#"${val%%[![:space:]]*}"}"
          if [[ "$val_trimmed" == \#* ]]; then
            val=""
          else
            val="${val%%[[:space:]]#*}"
            val="${val%"${val##*[![:space:]]}"}"
          fi
        fi
        last_val="$val"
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

# Update or append KEY=VALUE in an env file while preserving other lines and mode 600.
# Matches both KEY=... and `export KEY=...` (with optional spaces) and rewrites all matching lines.
set_env_value() {
  local file="$1"
  local target_key="$2"
  local raw_val="$3"
  local formatted
  formatted="$(format_env_value "$raw_val")"
  local tmp_file
  tmp_file="$(mktemp)"
  local found=0
  local line trimmed_line key
  (
    umask 077
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      trimmed_line="${line#"${line%%[![:space:]]*}"}"
      if [[ "$trimmed_line" == *=* && "$trimmed_line" != \#* ]]; then
        key="$(parse_env_key "${trimmed_line%%=*}")"
        if [[ "$key" == "$target_key" ]]; then
          printf '%s=%s\n' "$target_key" "$formatted"
          found=1
          continue
        fi
      fi
      printf '%s\n' "$line"
    done < "$file" > "$tmp_file"
    if (( found == 0 )); then
      printf '%s=%s\n' "$target_key" "$formatted" >> "$tmp_file"
    fi
    chmod 600 "$tmp_file"
    mv "$tmp_file" "$file"
  )
}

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

prompt_backup_yes_default() {
  local prompt="$1"
  if [[ ! -t 0 ]] && ! ( exec </dev/tty >/dev/tty ) 2>/dev/null; then
    # Non-interactive with neither --backup nor --no-backup: safe default is back up.
    return 0
  fi
  local reply=""
  if [[ -t 0 ]]; then
    printf '%s\n> ' "$prompt"
    read -r reply
  else
    printf '%s\n> ' "$prompt" > /dev/tty
    read -r reply < /dev/tty
  fi
  reply="${reply#"${reply%%[![:space:]]*}"}"
  reply="${reply%"${reply##*[![:space:]]}"}"
  if [[ -z "$reply" ]]; then
    return 0
  fi
  case "$reply" in
    [Yy]|[Yy][Ee][Ss]) return 0 ;;
    *) return 1 ;;
  esac
}

sha256_write() {
  local dir="$1"
  shift
  (
    cd "$dir"
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum "$@" > SHA256SUMS
    elif command -v shasum >/dev/null 2>&1; then
      shasum -a 256 "$@" > SHA256SUMS
    else
      die "Missing sha256sum or shasum command." 1
    fi
  )
}

sha256_verify() {
  local dir="$1"
  (
    cd "$dir"
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum -c SHA256SUMS >/dev/null
    elif command -v shasum >/dev/null 2>&1; then
      shasum -a 256 -c SHA256SUMS >/dev/null
    else
      die "Missing sha256sum or shasum command." 1
    fi
  )
}

has_fold_profile() {
  local profiles="$1"
  local fold_url="$2"
  case ",${profiles}," in
    *,fold,*) return 0 ;;
  esac
  [[ -n "$fold_url" ]]
}

extract_image_tag() {
  local img="$1"
  if [[ "$img" == *:* ]]; then
    printf '%s' "${img##*:}"
  else
    printf ''
  fi
}

# Extract the default value from `${KEY:-default}` in a docker-compose.yml file
# (fallback when versions.env is absent).
read_compose_default() {
  local compose_file="$1"
  local key="$2"
  [[ -f "$compose_file" ]] || return 1
  local line val
  line="$(grep -m1 -E "\\\$\{${key}:-" "$compose_file" 2>/dev/null || true)"
  [[ -n "$line" ]] || return 1
  val="${line#*\$\{"${key}":-}"
  val="${val%%\}*}"
  val="${val%\"}"
  val="${val%\'}"
  [[ -n "$val" ]] || return 1
  printf '%s' "$val"
}

# Read the installed release's default pin for KEY from versions.env (when its
# ARC_VERSION matches current_ver) or docker-compose.yml (fallback).
read_old_default_pin() {
  local install_dir="$1"
  local key="$2"
  local current_ver="${3:-}"
  local val="" file_ver=""
  if [[ -f "${install_dir}/versions.env" ]]; then
    file_ver="$(read_env_value "${install_dir}/versions.env" "ARC_VERSION" || true)"
    file_ver="${file_ver#v}"
    if [[ -z "$current_ver" || -z "$file_ver" || "$file_ver" == "$current_ver" ]]; then
      val="$(read_env_value "${install_dir}/versions.env" "$key" || true)"
    fi
  fi
  if [[ -z "$val" && -f "${install_dir}/docker-compose.yml" ]]; then
    val="$(read_compose_default "${install_dir}/docker-compose.yml" "$key" || true)"
  fi
  printf '%s' "$val"
}

# Update KEY in staged_env to target_val ONLY when current_val is unset/empty or
# matches the installed release's default (old_default). Any explicit user override
# is left untouched so both pre-pull and the upgraded stack keep it.
update_pin_preserving_override() {
  local staged_env="$1"
  local key="$2"
  local current_val="$3"
  local old_default="$4"
  local target_val="$5"
  [[ -n "$target_val" ]] || return 0
  if [[ -z "$current_val" || ( -n "$old_default" && "$current_val" == "$old_default" ) ]]; then
    set_env_value "$staged_env" "$key" "$target_val"
  fi
}

# ============================================================================
# STAGING TARGET RELEASE
# ============================================================================

curl_fetch() {
  local url="$1"
  shift
  if [[ "$url" == https://* ]]; then
    curl --proto '=https' --tlsv1.2 -fsSL "$@" "$url"
  else
    curl -fsSL "$@" "$url"
  fi
}

stage_target_release() {
  local target_ver="$1"
  local stage_dir="$2"
  local tarball_url="$OPT_TARBALL_URL"
  if [[ -z "$tarball_url" ]]; then
    tarball_url="https://github.com/${REPO_OWNER}/${REPO_NAME}/archive/refs/tags/v${target_ver}.tar.gz"
  fi

  local archive_file="${TMP_WORK_DIR}/target-release.tar.gz"
  local extract_dir="${TMP_WORK_DIR}/target-extract"
  mkdir -p "$extract_dir" "$stage_dir"

  curl_fetch "$tarball_url" -o "$archive_file"

  local deploy_prefix
  deploy_prefix="$(tar -tzf "$archive_file" | awk -F/ '
    !found && $1 == "deploy" { print "deploy"; found=1 }
    !found && $2 == "deploy" { print $1 "/deploy"; found=1 }
  ')"
  if [[ -z "$deploy_prefix" ]]; then
    die "Target release archive did not contain a deploy/ directory." 1
  fi

  tar -xzf "$archive_file" -C "$extract_dir" "$deploy_prefix"

  local src_dir="${extract_dir}/${deploy_prefix}"
  if [[ ! -f "${src_dir}/docker-compose.yml" ]]; then
    die "Target release deploy/ directory is missing docker-compose.yml." 1
  fi

  (
    cd "$src_dir"
    tar -cf - --exclude='./.env' --exclude='.env' .
  ) | (
    cd "$stage_dir"
    tar -xf -
  )
}

fetch_release_notes() {
  local target_ver="$1"
  if [[ -n "${ARC_UPGRADE_SKIP_NOTES_API:-}" ]]; then
    return 1
  fi
  local api_url="https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/tags/v${target_ver}"
  local json
  json="$(curl_fetch "$api_url" --max-time 10 -H 'Accept: application/vnd.github+json' 2>/dev/null || true)"
  [[ -n "$json" ]] || return 1

  if command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
    body = (data.get("body") or "").strip()
    if body:
        print(body)
        sys.exit(0)
except Exception:
    pass
sys.exit(1)
' <<< "$json"
    return $?
  elif command -v jq >/dev/null 2>&1; then
    local body
    body="$(jq -r '.body // ""' <<< "$json" 2>/dev/null || true)"
    if [[ -n "$body" ]]; then
      printf '%s\n' "$body"
      return 0
    fi
  fi
  return 1
}

# ============================================================================
# BACKUP (STOP ORDER, EXIT-137 GUARD, CUSTOM FOLD PATH GUARD, CHECKSUMS)
# ============================================================================

check_custom_fold_paths() {
  local install_dir="$1"
  local env_file="${install_dir}/.env"
  local var val
  for var in ATTACHMENTS_PATH SUMMARIES_PATH REPOS_PATH DATABASE_PATH; do
    val="$(read_env_value "$env_file" "$var" || true)"
    if [[ -n "$val" ]]; then
      case "$val" in
        /data|/data/*) ;;
        *)
          # shellcheck disable=SC2059
          die "$(printf "$MSG_CUSTOM_FOLD_PATH_REFUSED_FMT" "$var" "$val")" 1
          ;;
      esac
    fi
  done

  local override_file
  for override_file in docker-compose.override.yml docker-compose.override.yaml compose.override.yml compose.override.yaml; do
    if [[ -f "${install_dir}/${override_file}" ]]; then
      if grep -Eq '^[[:space:]]+(fold|qdrant)[[:space:]]*:' "${install_dir}/${override_file}"; then
        # shellcheck disable=SC2059
        die "$(printf "$MSG_OVERRIDE_FOLD_REFUSED_FMT" "$override_file")" 1
      fi
    fi
  done
}

# Stop services in required order: fold first, then qdrant, then the rest.
# Verify every stopped container exited cleanly (not code 137 / SIGKILL).
stop_stack_and_verify_clean_exit() {
  local install_dir="$1"
  local current_ver="$2"

  # Record currently running container IDs for this project before stopping.
  local running_ids=()
  local cid
  while IFS= read -r cid; do
    [[ -n "$cid" ]] && running_ids+=("$cid")
  done < <(
    cd "$install_dir"
    run_compose --profile fold --profile voice-bot ps -q 2>/dev/null || true
  )

  # 1. Stop fold first.
  (
    cd "$install_dir"
    run_compose --profile fold stop fold >/dev/null 2>&1 || true
  )

  # 2. Stop qdrant second.
  (
    cd "$install_dir"
    run_compose --profile fold stop qdrant >/dev/null 2>&1 || true
  )

  # 3. Stop all remaining services.
  (
    cd "$install_dir"
    run_compose --profile fold --profile voice-bot stop >/dev/null
  )

  # 4. Verify every stopped container has exited cleanly (not code 137 / SIGKILL).
  if (( ${#running_ids[@]} > 0 )); then
    local status exit_code cname
    for cid in "${running_ids[@]}"; do
      status="$(docker inspect --format '{{.State.Status}}' "$cid" 2>/dev/null || echo "")"
      exit_code="$(docker inspect --format '{{.State.ExitCode}}' "$cid" 2>/dev/null || echo "")"
      cname="$(docker inspect --format '{{.Name}}' "$cid" 2>/dev/null || echo "$cid")"
      cname="${cname#/}"
      if [[ "$status" == "running" || "$exit_code" == "137" ]]; then
        (
          cd "$install_dir"
          run_compose up -d >/dev/null 2>&1 || true
        )
        # shellcheck disable=SC2059
        die "$(printf "$MSG_BACKUP_UNCLEAN_STOP_FMT" "$cname" "$current_ver")" 1
      fi
    done
  fi
}

check_backup_disk_space() {
  local backup_parent="$1"
  local helper_image="$2"
  shift 2
  local vols=("$@")

  local total_kb=0
  local v kb
  for v in "${vols[@]}"; do
    kb="$(docker run --rm -v "${v}:/src:ro" "$helper_image" du -sk /src 2>/dev/null | awk '{print $1}' || echo 0)"
    if [[ "$kb" =~ ^[0-9]+$ ]]; then
      total_kb=$(( total_kb + kb ))
    fi
  done

  # Require estimated size + 20% safety margin (minimum 256 MiB).
  local needed_kb=$(( total_kb + total_kb / 5 + 262144 ))
  local probe="$backup_parent"
  while [[ ! -d "$probe" && "$probe" != "/" ]]; do
    probe="$(dirname -- "$probe")"
  done
  local avail_kb
  avail_kb="$(df -Pk "$probe" 2>/dev/null | awk 'NR==2 {print $4}')"
  if [[ "$avail_kb" =~ ^[0-9]+$ ]] && (( avail_kb < needed_kb )); then
    printf 'Insufficient free disk space for backup in %s (need ~%s MiB, have %s MiB).\n' \
      "$backup_parent" "$(( needed_kb / 1024 ))" "$(( avail_kb / 1024 ))" >&2
    return 1
  fi
  return 0
}

take_backup() {
  local install_dir="$1"
  local backup_parent="$2"
  local current_ver="$3"
  local fold_enabled="$4"
  local helper_image="$5"
  local out_dir_var="$6"

  local env_file="${install_dir}/.env"
  local project_name
  project_name="$(read_env_value "$env_file" "COMPOSE_PROJECT_NAME" || echo "arc")"
  [[ -n "$project_name" ]] || project_name="arc"

  # Check custom Fold paths outside /data (in .env or compose override files) before stopping anything.
  if [[ "$fold_enabled" == "1" ]]; then
    check_custom_fold_paths "$install_dir" || return 1
  fi

  # Required Arc pair: player-one-home (vault keyring) + player-one-state (vault.db + SQLite DBs).
  local req_short=("player-one-home" "player-one-state")
  local opt_short=("player-one-tools" "search-indexer-data")
  if [[ "$fold_enabled" == "1" ]]; then
    opt_short+=("fold-data" "qdrant-data" "fold-secret")
  fi
  # Never include fastembed-cache (model download cache).

  local short_vols=()
  local full_vols=()
  local s full_name
  for s in "${req_short[@]}"; do
    full_name="${project_name}_${s}"
    if ! docker volume inspect "$full_name" >/dev/null 2>&1; then
      printf 'Required volume "%s" not found; cannot take a complete backup.\n' "$full_name" >&2
      return 1
    fi
    short_vols+=("$s")
    full_vols+=("$full_name")
  done

  for s in "${opt_short[@]}"; do
    full_name="${project_name}_${s}"
    if docker volume inspect "$full_name" >/dev/null 2>&1; then
      short_vols+=("$s")
      full_vols+=("$full_name")
    fi
  done

  # Ensure helper image is present and check free disk space BEFORE stopping stack.
  if ! docker image inspect "$helper_image" >/dev/null 2>&1; then
    docker pull -q "$helper_image" >/dev/null || return 1
  fi
  check_backup_disk_space "$backup_parent" "$helper_image" "${full_vols[@]}" || return 1

  local ts created_backup_dir
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  created_backup_dir="${backup_parent}/${ts}-v${current_ver}"

  (
    umask 077
    mkdir -p "$backup_parent" || exit 1
    mkdir -p "$created_backup_dir" || exit 1
    chmod 700 "$created_backup_dir" || exit 1
    touch "${created_backup_dir}/.incomplete" || exit 1
  ) || return 1

  printf '%s\n' "$MSG_BACKUP_STOPPING"
  stop_stack_and_verify_clean_exit "$install_dir" "$current_ver" || return 1

  # shellcheck disable=SC2059
  printf "$MSG_BACKUP_COPYING_FMT\n" "$created_backup_dir"

  local backup_files=()
  local idx
  for idx in "${!short_vols[@]}"; do
    local vol_short="${short_vols[$idx]}"
    local vol_full="${full_vols[$idx]}"
    local archive_name="${vol_short}.tar.gz"
    # Stream tar stdout to host file under umask 077 so archives are always user-owned 0600,
    # even on Linux with rootful Docker (avoids root-owned 0644 files and chmod EPERM).
    if ! (
      umask 077
      docker run --rm \
        -v "${vol_full}:/src:ro" \
        "$helper_image" \
        tar czf - -C /src . > "${created_backup_dir}/${archive_name}"
    ); then
      return 1
    fi
    chmod 600 "${created_backup_dir}/${archive_name}" || return 1
    backup_files+=("$archive_name")
  done

  (
    umask 077
    cp "${install_dir}/.env" "${created_backup_dir}/.env" || exit 1
    chmod 600 "${created_backup_dir}/.env" || exit 1
    cp "${install_dir}/docker-compose.yml" "${created_backup_dir}/docker-compose.yml" || exit 1
    chmod 600 "${created_backup_dir}/docker-compose.yml" || exit 1

    if [[ -f "${install_dir}/versions.env" ]]; then
      cp "${install_dir}/versions.env" "${created_backup_dir}/versions.env" || exit 1
      chmod 600 "${created_backup_dir}/versions.env" || exit 1
    fi

    local cur_fold_ver cur_fold_img cur_qdrant cur_traefik cur_profiles
    cur_fold_ver="$(read_env_value "$env_file" "FOLD_VERSION" || true)"
    cur_fold_img="$(read_env_value "$env_file" "FOLD_IMAGE" || true)"
    cur_qdrant="$(read_env_value "$env_file" "QDRANT_IMAGE" || true)"
    cur_traefik="$(read_env_value "$env_file" "TRAEFIK_IMAGE" || true)"
    cur_profiles="$(read_env_value "$env_file" "COMPOSE_PROFILES" || true)"

    local IFS=,
    local vols_csv="${short_vols[*]}"
    {
      printf 'BACKUP_FORMAT=1\n'
      printf 'BACKUP_CREATED_AT=%s\n' "$ts"
      printf 'ARC_VERSION=%s\n' "$current_ver"
      printf 'COMPOSE_PROJECT_NAME=%s\n' "$project_name"
      printf 'COMPOSE_PROFILES=%s\n' "$cur_profiles"
      printf 'FOLD_VERSION=%s\n' "$cur_fold_ver"
      printf 'FOLD_IMAGE=%s\n' "$cur_fold_img"
      printf 'QDRANT_IMAGE=%s\n' "$cur_qdrant"
      printf 'TRAEFIK_IMAGE=%s\n' "$cur_traefik"
      printf 'VOLUMES_INCLUDED=%s\n' "$vols_csv"
    } > "${created_backup_dir}/manifest.env" || exit 1
    chmod 600 "${created_backup_dir}/manifest.env" || exit 1
  ) || return 1

  backup_files+=(".env" "docker-compose.yml")
  if [[ -f "${created_backup_dir}/versions.env" ]]; then
    backup_files+=("versions.env")
  fi
  backup_files+=("manifest.env")

  printf '%s\n' "$MSG_BACKUP_VERIFYING"
  sha256_write "$created_backup_dir" "${backup_files[@]}" || return 1
  chmod 600 "${created_backup_dir}/SHA256SUMS" || return 1
  sha256_verify "$created_backup_dir" || return 1

  rm -f "${created_backup_dir}/.incomplete" || return 1

  # shellcheck disable=SC2059
  printf "$MSG_BACKUP_COMPLETE_FMT\n\n" "$created_backup_dir"
  printf '%s\n\n' "$MSG_BACKUP_SECRETS_WARNING"

  printf -v "$out_dir_var" '%s' "$created_backup_dir"
}

# ============================================================================
# FOLD EMBEDDING PROVIDER AND PREFLIGHT
# ============================================================================

# The three .env names Fold takes an embedding provider from, in the order the
# installer offers them. OpenAI is left out on purpose (see docker-compose.yml).
FOLD_EMBED_VARS=(GOOGLE_API_KEY OPENROUTER_API_KEY OLLAMA_URL)

# The provider .env already has, by variable name (empty when none).
current_fold_embedding_var() {
  local env_file="$1" var val
  for var in "${FOLD_EMBED_VARS[@]}"; do
    val="$(read_env_value "$env_file" "$var" || true)"
    if [[ -n "$val" ]]; then
      printf '%s' "$var"
      return 0
    fi
  done
}

# The provider from flags: sets FOLD_EMBED_VAR and FOLD_EMBED_VALUE. Key files are
# read here, before anything changes; the key is never printed.
FOLD_EMBED_VAR=""
FOLD_EMBED_VALUE=""
read_fold_key_file() {
  local path="$1"
  # shellcheck disable=SC2059
  [[ -r "$path" && ! -d "$path" ]] || die "$(printf "$MSG_FOLD_EMBEDDING_KEY_FILE_UNREADABLE_FMT" "$path")" 2
  FOLD_EMBED_VALUE="$(tr -d '[:space:]' < "$path")"
  # shellcheck disable=SC2059
  [[ -n "$FOLD_EMBED_VALUE" ]] || die "$(printf "$MSG_FOLD_EMBEDDING_KEY_FILE_EMPTY_FMT" "$path")" 2
}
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

fold_embedding_name() {
  case "$1" in
    GOOGLE_API_KEY) printf 'Google Gemini' ;;
    OPENROUTER_API_KEY) printf 'OpenRouter' ;;
    OLLAMA_URL) printf 'Ollama' ;;
  esac
}

# Fold is part of Arc and needs exactly one embedding provider. Stops before any
# change when .env has none and no flag gives one, or when a flag would switch
# an existing provider (that needs a reindex).
require_fold_embedding() {
  local env_file="$1" target_ver="$2" current_var
  current_var="$(current_fold_embedding_var "$env_file")"
  fold_embedding_from_flags
  if [[ -z "$FOLD_EMBED_VAR" ]]; then
    if [[ -z "$current_var" ]]; then
      # shellcheck disable=SC2059
      die "$(printf "$MSG_FOLD_EMBEDDING_MISSING_FMT" "$target_ver" "$target_ver" "$target_ver")" 2
    fi
    return 0
  fi
  if [[ -n "$current_var" && "$current_var" != "$FOLD_EMBED_VAR" ]]; then
    local current_name
    current_name="$(fold_embedding_name "$current_var")"
    # shellcheck disable=SC2059
    die "$(printf "$MSG_FOLD_EMBEDDING_SWITCH_REFUSED_FMT" "$current_name" "$current_name")" 2
  fi
}

# Writes the chosen provider into the staged .env and empties the other two.
apply_fold_embedding() {
  local staged_env="$1" var
  [[ -n "$FOLD_EMBED_VAR" ]] || return 0
  for var in "${FOLD_EMBED_VARS[@]}"; do
    if [[ "$var" == "$FOLD_EMBED_VAR" ]]; then
      set_env_value "$staged_env" "$var" "$FOLD_EMBED_VALUE"
    elif read_env_value "$staged_env" "$var" >/dev/null; then
      set_env_value "$staged_env" "$var" ""
    fi
  done
}

get_ram_mib() {
  if [[ -n "${ARC_INSTALL_MEM_MIB_OVERRIDE:-}" ]]; then
    printf '%s' "$ARC_INSTALL_MEM_MIB_OVERRIDE"
    return 0
  fi
  if [[ "$(uname -s 2>/dev/null)" == "Darwin" ]]; then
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
  local avail_kb
  avail_kb="$(df -Pk "$1" 2>/dev/null | awk 'NR==2 {print $4}')"
  # -1 when df can't say; under 1 GiB free reads as 0, which is checked.
  if [[ -z "$avail_kb" || ! "$avail_kb" =~ ^[0-9]+$ ]]; then
    echo -1
  else
    echo $(( avail_kb / 1024 / 1024 ))
  fi
}

# RAM and free disk before the pull, with install.sh's thresholds: this upgrade
# may add Fold and qdrant to an Arc that ran without them.
run_preflight() {
  local dir="$1" ram_mib ram_gb disk_gib
  (( OPT_FORCE_PREFLIGHT == 1 )) && return 0
  ram_mib="$(get_ram_mib)"
  ram_gb=$(( (ram_mib + 512) / 1024 ))
  if (( ram_mib > 0 && ram_mib < MIN_RAM_MIB )); then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_PREFLIGHT_RAM_FMT" "$ram_gb")" 1
  fi
  disk_gib="$(get_free_disk_gib "$dir")"
  if (( disk_gib >= 0 && disk_gib < MIN_DISK_GIB )); then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_PREFLIGHT_DISK_FMT" "$disk_gib" "$dir")" 1
  fi
}

# ============================================================================
# ARGUMENT PARSING
# ============================================================================

parse_args() {
  while (( $# > 0 )); do
    case "$1" in
      --backup)
        OPT_BACKUP_MODE="yes"
        shift
        ;;
      --no-backup)
        OPT_BACKUP_MODE="no"
        shift
        ;;
      --restore)
        [[ $# -ge 2 ]] || die "Missing value for --restore" 2
        OPT_RESTORE_DIR="$2"
        shift 2
        ;;
      --backup-dir)
        [[ $# -ge 2 ]] || die "Missing value for --backup-dir" 2
        OPT_BACKUP_PARENT="$2"
        shift 2
        ;;
      --dir)
        [[ $# -ge 2 ]] || die "Missing value for --dir" 2
        OPT_DIR="$2"
        shift 2
        ;;
      --tarball-url)
        [[ $# -ge 2 ]] || die "Missing value for --tarball-url" 2
        OPT_TARBALL_URL="$2"
        shift 2
        ;;
      --skip-smoke)
        OPT_SKIP_SMOKE=1
        shift
        ;;
      --force)
        OPT_FORCE=1
        shift
        ;;
      --force-preflight)
        OPT_FORCE_PREFLIGHT=1
        shift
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
      --dry-run)
        OPT_DRY_RUN=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      -*)
        die "Unknown option: $1 (run upgrade.sh --help)" 2
        ;;
      *)
        if [[ -z "$OPT_TARGET_VERSION" ]]; then
          OPT_TARGET_VERSION="$1"
          shift
        else
          die "Unexpected argument: $1 (run upgrade.sh --help)" 2
        fi
        ;;
    esac
  done

  if [[ -z "$OPT_TARGET_VERSION" ]]; then
    usage >&2
    exit 2
  fi
  if (( OPT_FOLD_PROVIDER_FLAGS > 1 )); then
    die "$MSG_FOLD_EMBEDDING_BOTH" 2
  fi
  if [[ -n "$OPT_FOLD_OLLAMA_URL" ]] && ! [[ "$OPT_FOLD_OLLAMA_URL" =~ ^https?://[A-Za-z0-9._~:@%/-]+$ ]]; then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_FOLD_OLLAMA_URL_INVALID_FMT" "$OPT_FOLD_OLLAMA_URL")" 2
  fi
}

# First "N.N" or "N.N.N" in a version string ("Docker Compose version v2.30.0" -> 2.30.0).
version_number() {
  if [[ "$1" =~ ([0-9]+\.[0-9]+(\.[0-9]+)?) ]]; then
    printf '%s\n' "${BASH_REMATCH[1]}"
  fi
}

# Refuse, before the backup, pull or any file changes, a Docker too old for the
# target release's docker-compose.yml.
# A known version below the floor stops; a version that cannot be read only
# warns, since Compose itself still refuses the file.
check_docker_floor() {
  local os="$1"
  local engine compose too_old=0
  engine="$(version_number "$(docker version --format '{{.Server.Version}}' 2>/dev/null || true)")"
  compose="$(version_number "$(run_compose version --short 2>/dev/null || true)")"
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
  if [[ -z "$engine" || -z "$compose" ]]; then
    # shellcheck disable=SC2059
    printf "$MSG_DOCKER_VERSION_UNKNOWN_FMT\n" "$engine" "$compose" "$MIN_DOCKER_ENGINE" "$MIN_DOCKER_COMPOSE" >&2
  fi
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
  docker_os="$(docker info --format '{{.OperatingSystem}}' 2>/dev/null || true)"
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

# ============================================================================
# MAIN
# ============================================================================

main() {
  parse_args "$@"
  TMP_WORK_DIR="$(mktemp -d)"

  local target_ver
  target_ver="$(normalize_version "$OPT_TARGET_VERSION")"

  local install_dir
  install_dir="$(CDPATH='' cd -- "${OPT_DIR%/}" && pwd)"
  local env_file="${install_dir}/.env"
  [[ -f "$env_file" ]] || die "Cannot find ${env_file}. Run install.sh first or pass --dir <install-dir>." 1

  local current_ver
  current_ver="$(read_env_value "$env_file" "ARC_VERSION" || true)"
  [[ -n "$current_ver" ]] || die "ARC_VERSION is not set in ${env_file}." 1
  current_ver="$(normalize_version "$current_ver")"

  # 1. Version comparison and downgrade guard.
  local cmp
  cmp="$(semver_cmp "$target_ver" "$current_ver")"

  if [[ "$cmp" == "0" && "$OPT_FORCE" != "1" ]]; then
    # shellcheck disable=SC2059
    printf "$MSG_ALREADY_RUNNING_FMT\n" "$current_ver"
    exit 0
  fi

  if [[ "$cmp" == "-1" ]]; then
    if [[ -z "$OPT_RESTORE_DIR" ]]; then
      # shellcheck disable=SC2059
      die "$(printf "$MSG_DOWNGRADE_REFUSED_FMT" "$current_ver" "$target_ver" "$target_ver" "$target_ver")" 1
    fi
    local restore_manifest="${OPT_RESTORE_DIR}/manifest.env"
    [[ -f "$restore_manifest" ]] || die "Backup folder is missing manifest.env: ${OPT_RESTORE_DIR}" 1
    local backup_ver
    backup_ver="$(read_env_value "$restore_manifest" "ARC_VERSION" || true)"
    backup_ver="${backup_ver#v}"
    if [[ "$backup_ver" != "$target_ver" ]]; then
      # shellcheck disable=SC2059
      die "$(printf "$MSG_RESTORE_VERSION_MISMATCH_FMT" "$OPT_RESTORE_DIR" "$backup_ver" "$target_ver" "$target_ver" "$OPT_RESTORE_DIR" "$backup_ver")" 1
    fi
    local restore_args=("$OPT_RESTORE_DIR" "--dir" "$install_dir")
    (( OPT_DRY_RUN == 1 )) && restore_args+=("--dry-run")
    (( OPT_SKIP_SMOKE == 1 )) && restore_args+=("--skip-smoke")
    cleanup
    exec "${install_dir}/restore.sh" "${restore_args[@]}"
  fi

  # Docker floor first: an old Docker stops here, before the backup, the pull or any file.
  local host_os="linux"
  [[ "$(uname -s 2>/dev/null || true)" == "Darwin" ]] && host_os="macos"
  check_docker_floor "$host_os"

  local profiles fold_url current_fold_ver current_fold_image public_url
  profiles="$(read_env_value "$env_file" "COMPOSE_PROFILES" || true)"
  fold_url="$(read_env_value "$env_file" "FOLD_URL" || true)"
  current_fold_ver="$(read_env_value "$env_file" "FOLD_VERSION" || true)"
  current_fold_image="$(read_env_value "$env_file" "FOLD_IMAGE" || true)"
  public_url="$(read_env_value "$env_file" "PLAYER_ONE_PUBLIC_URL" || echo "http://localhost:8080")"

  if [[ -z "$current_fold_ver" && -n "$current_fold_image" ]]; then
    current_fold_ver="$(extract_image_tag "$current_fold_image")"
  fi
  current_fold_ver="${current_fold_ver#v}"

  # Fold is part of Arc: this upgrade brings it to an Arc that ran without it.
  # has_fold_profile still says whether the current install already ran it.
  local fold_enabled="1"
  local fold_was_on="0"
  if has_fold_profile "$profiles" "$fold_url"; then
    fold_was_on="1"
  fi

  # Before anything changes: an embedding provider, then RAM and disk.
  require_fold_embedding "$env_file" "$target_ver"
  run_preflight "$install_dir"

  # 2. Stage target release deploy files (live stack untouched).
  local stage_dir="${TMP_WORK_DIR}/stage-deploy"
  local target_fold_ver="" target_qdrant_image="" target_traefik_image="" helper_image="$DEFAULT_BACKUP_HELPER_IMAGE"

  if (( OPT_DRY_RUN == 1 )) && [[ -z "$OPT_TARBALL_URL" ]]; then
    mkdir -p "$stage_dir"
    cp "${install_dir}/docker-compose.yml" "${stage_dir}/docker-compose.yml"
    if [[ -f "${install_dir}/versions.env" ]]; then
      cp "${install_dir}/versions.env" "${stage_dir}/versions.env"
    fi
  else
    stage_target_release "$target_ver" "$stage_dir"
  fi

  if [[ -f "${stage_dir}/versions.env" ]]; then
    local raw_fold_ver
    raw_fold_ver="$(read_env_value "${stage_dir}/versions.env" "FOLD_VERSION" || true)"
    if [[ -n "$raw_fold_ver" ]]; then
      target_fold_ver="$(normalize_version "$raw_fold_ver")"
    fi
    target_qdrant_image="$(read_env_value "${stage_dir}/versions.env" "QDRANT_IMAGE" || true)"
    target_traefik_image="$(read_env_value "${stage_dir}/versions.env" "TRAEFIK_IMAGE" || true)"
    local hi
    hi="$(read_env_value "${stage_dir}/versions.env" "BACKUP_HELPER_IMAGE" || true)"
    [[ -n "$hi" ]] && helper_image="$hi"
  fi

  # 3. Display version transition and release notes.
  # shellcheck disable=SC2059
  printf "$MSG_HEADER_ARC_FMT\n" "$current_ver" "$target_ver"
  if [[ "$fold_enabled" == "1" && -n "$target_fold_ver" ]]; then
    local from_fold_display="default"
    [[ "$fold_was_on" == "1" ]] || from_fold_display="not installed"
    [[ -n "$current_fold_ver" ]] && from_fold_display="v${current_fold_ver}"
    # shellcheck disable=SC2059
    printf "$MSG_HEADER_FOLD_FMT\n" "$from_fold_display" "v${target_fold_ver}"
  fi
  printf '\n'
  # shellcheck disable=SC2059
  printf "$MSG_RELEASE_NOTES_HEADER_FMT\n" "$target_ver"
  local notes
  if notes="$(fetch_release_notes "$target_ver")"; then
    printf '%s\n' "$notes"
  else
    # shellcheck disable=SC2059
    printf "$MSG_RELEASE_NOTES_FALLBACK_FMT\n" "$REPO_OWNER" "$REPO_NAME" "$target_ver"
  fi
  if [[ "$fold_enabled" == "1" && -n "$target_fold_ver" ]]; then
    # shellcheck disable=SC2059
    printf "$MSG_FOLD_RELEASE_NOTES_FMT\n" "$target_fold_ver" "$target_fold_ver"
  fi
  printf '\n'

  # 4. Decide whether to back up first.
  local do_backup=1
  case "$OPT_BACKUP_MODE" in
    yes)
      do_backup=1
      ;;
    no)
      do_backup=0
      # shellcheck disable=SC2059
      printf "$MSG_BACKUP_SKIPPED_FMT\n\n" "$current_ver"
      ;;
    prompt)
      local offer_msg="$MSG_BACKUP_OFFER_ARC_ONLY"
      [[ "$fold_enabled" == "1" ]] && offer_msg="$MSG_BACKUP_OFFER_WITH_FOLD"
      if (( OPT_DRY_RUN == 1 )); then
        printf '[dry-run] prompt (default yes): %s\n\n' "$offer_msg"
        do_backup=1
      elif prompt_backup_yes_default "$offer_msg"; then
        do_backup=1
      else
        do_backup=0
        # shellcheck disable=SC2059
        printf "$MSG_BACKUP_SKIPPED_FMT\n\n" "$current_ver"
      fi
      ;;
  esac

  # Prepare staged .env with target pins (mode 600) for pre-pull.
  # ARC_VERSION always moves to the requested target version. Companion image/version
  # pins (TRAEFIK_IMAGE, QDRANT_IMAGE, FOLD_VERSION) update only when unset or still
  # equal to the installed release's default; explicit user overrides stay untouched
  # (as do FOLD_IMAGE and PLAYER_ONE_*_IMAGE, which upgrade.sh never writes).
  local current_traefik_image current_qdrant_image current_fold_ver_raw
  current_traefik_image="$(read_env_value "$env_file" "TRAEFIK_IMAGE" || true)"
  current_qdrant_image="$(read_env_value "$env_file" "QDRANT_IMAGE" || true)"
  current_fold_ver_raw="$(read_env_value "$env_file" "FOLD_VERSION" || true)"
  current_fold_ver_raw="${current_fold_ver_raw#v}"

  local old_default_traefik old_default_qdrant old_default_fold_ver
  old_default_traefik="$(read_old_default_pin "$install_dir" "TRAEFIK_IMAGE" "$current_ver")"
  old_default_qdrant="$(read_old_default_pin "$install_dir" "QDRANT_IMAGE" "$current_ver")"
  old_default_fold_ver="$(read_old_default_pin "$install_dir" "FOLD_VERSION" "$current_ver")"
  old_default_fold_ver="${old_default_fold_ver#v}"

  local staged_env="${TMP_WORK_DIR}/staged.env"
  (
    umask 077
    cp "$env_file" "$staged_env"
    chmod 600 "$staged_env"
  )
  set_env_value "$staged_env" "ARC_VERSION" "$target_ver"
  apply_fold_embedding "$staged_env"
  update_pin_preserving_override "$staged_env" "TRAEFIK_IMAGE" "$current_traefik_image" "$old_default_traefik" "$target_traefik_image"
  if [[ "$fold_enabled" == "1" ]]; then
    # Update FOLD_VERSION and QDRANT_IMAGE only if unset or still at the old release default;
    # leave any explicit override (including FOLD_IMAGE) untouched.
    update_pin_preserving_override "$staged_env" "FOLD_VERSION" "$current_fold_ver_raw" "$old_default_fold_ver" "$target_fold_ver"
    update_pin_preserving_override "$staged_env" "QDRANT_IMAGE" "$current_qdrant_image" "$old_default_qdrant" "$target_qdrant_image"
  fi

  local backup_parent="${OPT_BACKUP_PARENT:-${install_dir}/backups}"
  if [[ "$backup_parent" != /* ]]; then
    backup_parent="$(pwd)/${backup_parent}"
  fi
  backup_parent="${backup_parent%/}"
  if (( OPT_DRY_RUN == 1 )); then
    printf '[dry-run] pre-pull target images for v%s\n' "$target_ver"
    if (( do_backup == 1 )); then
      printf '[dry-run] stop fold -> qdrant -> rest, verify exit codes != 137, archive volumes + .env to %q\n' "$backup_parent"
    fi
    printf '[dry-run] apply staged deploy files, update ARC_VERSION=%s in %q\n' "$target_ver" "$env_file"
    printf '[dry-run] (cd %q && docker compose up -d)\n' "$install_dir"
    if (( OPT_SKIP_SMOKE == 0 )); then
      printf '[dry-run] (cd %q && ./smoke-check.sh)\n' "$install_dir"
    fi
    exit 0
  fi

  # 5. Pre-pull target images while the live stack stays running.
  local pull_compose_args=(-f "${stage_dir}/docker-compose.yml")
  if [[ -f "${install_dir}/docker-compose.override.yml" ]]; then
    pull_compose_args+=(-f "${install_dir}/docker-compose.override.yml")
  fi
  if ! run_compose "${pull_compose_args[@]}" --env-file "$staged_env" pull; then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_PULL_FAILED_FMT" "$target_ver" "$current_ver")" 1
  fi

  # 6. Take backup if chosen.
  local backup_dir=""
  if (( do_backup == 1 )); then
    if ! take_backup "$install_dir" "$backup_parent" "$current_ver" "$fold_enabled" "$helper_image" backup_dir; then
      (
        cd "$install_dir"
        run_compose up -d >/dev/null 2>&1 || true
      )
      # shellcheck disable=SC2059
      die "$(printf "$MSG_BACKUP_FAILED_FMT" "$current_ver")" 1
    fi
  fi

  # 7. Apply staged deploy files (never touching .env or docker-compose.override.yml) and updated pins.
  # Back up .env to .env.pre-upgrade.<ts> (0600) first, write .env.new.$$ under umask 077, and
  # mv -f atomically onto .env so a mid-write failure never truncates .env.
  local upgrade_ok=1
  local apply_ts pre_upgrade_env=""
  apply_ts="$(date -u +%Y%m%dT%H%M%SZ)"
  local pre_upgrade_candidate="${install_dir}/.env.pre-upgrade.${apply_ts}"
  TMP_ENV_NEW="${install_dir}/.env.new.$$"

  if (
    umask 077 &&
      cp -p "$env_file" "$pre_upgrade_candidate" &&
      chmod 600 "$pre_upgrade_candidate"
  ); then
    pre_upgrade_env="$pre_upgrade_candidate"
  else
    rm -f "$pre_upgrade_candidate"
    upgrade_ok=0
  fi

  if (( upgrade_ok == 1 )); then
    if ! (
      (
        cd "$stage_dir" &&
          tar -cf - --exclude='./.env' --exclude='.env' --exclude='./docker-compose.override.yml' --exclude='docker-compose.override.yml' .
      ) | (
        cd "$install_dir" &&
          tar -xf -
      )
    ); then
      upgrade_ok=0
    fi
  fi

  if (( upgrade_ok == 1 )); then
    local script
    for script in install.sh upgrade.sh restore.sh smoke-check.sh; do
      if [[ -f "${install_dir}/${script}" ]]; then
        if ! chmod +x "${install_dir}/${script}"; then
          upgrade_ok=0
          break
        fi
      fi
    done
  fi

  if (( upgrade_ok == 1 )); then
    if ! (
      umask 077 &&
        cp "$staged_env" "$TMP_ENV_NEW" &&
        chmod 600 "$TMP_ENV_NEW" &&
        mv -f "$TMP_ENV_NEW" "$env_file"
    ); then
      rm -f "$TMP_ENV_NEW"
      upgrade_ok=0
    fi
  fi
  TMP_ENV_NEW=""

  # 8. Recreate containers and smoke-check.
  if (( upgrade_ok == 1 )); then
    if ! (
      cd "$install_dir"
      run_compose up -d
    ); then
      upgrade_ok=0
    fi
  fi

  if (( upgrade_ok == 1 && OPT_SKIP_SMOKE == 0 )); then
    if ! (
      cd "$install_dir"
      ./smoke-check.sh
    ); then
      upgrade_ok=0
    fi
  fi

  if (( upgrade_ok == 0 )); then
    local fail_msg
    if [[ -n "$backup_dir" ]]; then
      # shellcheck disable=SC2059
      fail_msg="$(printf "$MSG_UPGRADE_FAIL_WITH_BACKUP_FMT" "$target_ver" "$install_dir" "$current_ver" "$install_dir" "$backup_dir")"
    else
      # shellcheck disable=SC2059
      fail_msg="$(printf "$MSG_UPGRADE_FAIL_NO_BACKUP_FMT" "$target_ver" "$current_ver" "$install_dir")"
    fi
    if [[ -n "$pre_upgrade_env" && -f "$pre_upgrade_env" ]]; then
      # shellcheck disable=SC2059
      fail_msg="${fail_msg}"$'\n\n'"$(printf "$MSG_UPGRADE_FAIL_ENV_BACKUP_FMT" "$pre_upgrade_env")"
    fi
    die "$fail_msg" 1
  fi

  # shellcheck disable=SC2059
  printf "$MSG_UPGRADE_SUCCESS_FMT\n" "$current_ver" "$target_ver" "$public_url"
  if [[ -n "$backup_dir" ]]; then
    # shellcheck disable=SC2059
    printf "$MSG_UPGRADE_SUCCESS_BACKUP_LINE_FMT\n" "$backup_dir"
  fi
}

main "$@"
