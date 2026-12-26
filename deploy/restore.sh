#!/usr/bin/env bash
# Restore a self-hosted Arc (and optional Fold Community) backup created by upgrade.sh.
#
# Usage:
#   ./restore.sh <backup-dir> [--yes] [--dir <install-dir>]
#
# Verifies SHA-256 checksums, enforces complete volume pairs (player-one-home +
# player-one-state, and fold-data + qdrant-data when Fold is included; fold-secret,
# Fold's token when .env has no FOLD_TOKEN, comes back whenever the backup has it), and
# pre-pulls the backup's pinned images before touching live volumes.

set -euo pipefail

# ============================================================================
# USER-FACING STRINGS (kept in one place for review and edits)
# ============================================================================

MSG_VERIFYING_FMT='Verifying backup integrity in %s...'
MSG_CHECKSUMS_OK='Checksums verified.'

MSG_CORRUPT_REFUSED_FMT='Refusing to restore %s: backup is incomplete or checksum verification failed.
Your running Arc installation was not changed.'

MSG_MISSING_PAIR_REFUSED_FMT='Refusing to restore %s: missing required volume "%s".
Both player-one-home (vault keyring) and player-one-state (vault database and instance state) must be restored together.
Your running Arc installation was not changed.'

MSG_MISSING_FOLD_PAIR_REFUSED_FMT='Refusing to restore %s: missing paired Fold volume "%s".
Both fold-data and qdrant-data must be restored together from the same backup.
Your running Arc installation was not changed.'

MSG_UNKNOWN_VOLUME_REFUSED_FMT='Refusing to restore %s: manifest lists unsupported volume "%s".
Only the known Arc and Fold volumes may be restored. Your running Arc installation was not changed.'

MSG_PROJECT_MISMATCH_REFUSED_FMT='Refusing to restore %s: backup .env sets COMPOSE_PROJECT_NAME="%s", which differs from this installation ("%s").
Your running Arc installation was not changed.'

MSG_ARCHIVE_TEST_FAILED_FMT='Refusing to restore %s: archive "%s" failed integrity test.
Your running Arc installation and volumes were not changed.'

MSG_RESTORE_MID_FAILURE_FMT='Restore failed partway through. Some volumes or config files may be partially restored and the stack may be stopped.
Your backup folder was not modified: %s

Re-running restore is safe once you have fixed the underlying error (for example free disk space):
  cd %s
  ./restore.sh %s'

MSG_CONFIRM_PROMPT_FMT='Ready to restore Arc backup:
  Folder:  %s
  Taken:   %s
  Version: v%s
  Volumes: %s

WARNING: This will stop Arc and overwrite your current data with this backup.
Continue with restore? [y/N] '

MSG_CANCELLED='Restore cancelled. Your running Arc installation was not changed.'

MSG_PULL_FAILED_FMT='Restore stopped: failed to pull images for v%s.
Your current data and running installation were not changed.'

MSG_RESTORING='Restoring volumes and configuration...'
MSG_STARTING_FMT='Starting Arc v%s...'
MSG_SMOKE='Running smoke check...'

MSG_SUCCESS_FMT='
Restore complete. Arc v%s is running at: %s
A copy of your previous .env was kept at: %s'

MSG_SMOKE_FAILED_FMT='Restore finished copying data, but the smoke check did not pass.
Your backup folder was not modified: %s

Inspect the logs:
  cd %s
  docker compose ps
  docker compose logs --tail 100 gateway
  ./smoke-check.sh'

MSG_REMOTE_DOCKER_REFUSED_FMT='Refusing to restore on a remote Docker endpoint (%s). Switch to a local Docker context (for example: docker context use default, or unset DOCKER_HOST), or re-run with --allow-remote-docker if that remote machine is where you want to restore Arc.'

# ============================================================================
# DEFAULTS AND STATE
# ============================================================================

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_BACKUP_HELPER_IMAGE="alpine:3.21@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab"

OPT_BACKUP_DIR=""
OPT_DIR="$SCRIPT_DIR"
OPT_YES=0
OPT_SKIP_SMOKE=0
OPT_ALLOW_REMOTE_DOCKER=0
OPT_DRY_RUN=0

RESTORE_IN_PROGRESS=0
RESTORE_TRAP_BACKUP_DIR=""
RESTORE_TRAP_INSTALL_DIR=""

on_exit() {
  local rc=$?
  if (( rc != 0 && RESTORE_IN_PROGRESS == 1 )); then
    # shellcheck disable=SC2059
    printf '\n'"$MSG_RESTORE_MID_FAILURE_FMT"'\n' \
      "$RESTORE_TRAP_BACKUP_DIR" "$RESTORE_TRAP_INSTALL_DIR" "$RESTORE_TRAP_BACKUP_DIR" >&2
  fi
}
trap on_exit EXIT
# Ctrl-C or TERM ends the restore with 130, so on_exit sees a failure and says
# what was left part way.
trap 'exit 130' INT TERM

# ============================================================================
# HELPERS
# ============================================================================

usage() {
  cat <<'EOF'
Usage: ./restore.sh <backup-dir> [options]

Options:
  --dir <path>    Install directory (default: directory containing restore.sh)
  --yes, -y       Skip overwrite confirmation prompt
  --skip-smoke    Skip ./smoke-check.sh after start
  --allow-remote-docker
                  Allow restoring on a remote Docker endpoint (ssh:// or non-local tcp://)
  --dry-run       Verify backup and print steps without changing live stack
  -h, --help      Show this help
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

run_compose() {
  (
    unset "${COMPOSE_UNSET_VARS[@]}"
    docker compose "$@"
  )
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

# Resolve the effective Docker daemon endpoint: DOCKER_HOST if set, else the
# active Docker context's endpoint.
resolve_docker_endpoint() {
  if [[ -n "${DOCKER_HOST:-}" ]]; then
    printf '%s' "$DOCKER_HOST"
    return 0
  fi
  if command -v docker >/dev/null 2>&1; then
    docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null | head -n 1 | tr -d '\r\n' || true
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

csv_contains() {
  local csv="$1"
  local needle="$2"
  case ",${csv}," in
    *",${needle},"*) return 0 ;;
    *) return 1 ;;
  esac
}

checksums_cover_file() {
  local sums_file="$1"
  local filename="$2"
  grep -Eq "[[:space:]](\\.\\/)?${filename}$" "$sums_file"
}

prompt_confirm_no_default() {
  local prompt="$1"
  local reply=""
  if [[ -t 0 ]]; then
    read -r -p "$prompt" reply
  elif ( exec </dev/tty >/dev/tty ) 2>/dev/null; then
    printf '%s' "$prompt" > /dev/tty
    read -r reply < /dev/tty
  else
    die "Cannot prompt for restore confirmation because no terminal is attached. Pass --yes to confirm." 2
  fi
  case "$reply" in
    [Yy]|[Yy][Ee][Ss]) return 0 ;;
    *) return 1 ;;
  esac
}

# ============================================================================
# VALIDATION
# ============================================================================

is_allowed_volume() {
  case "$1" in
    player-one-home|player-one-state|player-one-tools|search-indexer-data|fold-data|qdrant-data|fold-secret)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

resolve_live_project_name() {
  local install_dir="$1"
  local pname=""
  if [[ -f "${install_dir}/.env" ]]; then
    pname="$(read_env_value "${install_dir}/.env" "COMPOSE_PROJECT_NAME" || true)"
  fi
  if [[ -z "$pname" && -f "${install_dir}/docker-compose.yml" ]]; then
    pname="$(awk '/^[[:space:]]*name:[[:space:]]*/ { sub(/^[[:space:]]*name:[[:space:]]*/, ""); sub(/[[:space:]]*(#.*)?$/, ""); print; exit }' "${install_dir}/docker-compose.yml")"
  fi
  printf '%s' "${pname:-arc}"
}

validate_backup() {
  local backup_dir="$1"
  # shellcheck disable=SC2059
  printf "$MSG_VERIFYING_FMT\n" "$backup_dir"

  if [[ ! -d "$backup_dir" || -e "${backup_dir}/.incomplete" ]]; then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_CORRUPT_REFUSED_FMT" "$backup_dir")" 1
  fi

  local req_file
  for req_file in manifest.env SHA256SUMS .env docker-compose.yml; do
    if [[ ! -f "${backup_dir}/${req_file}" ]]; then
      # shellcheck disable=SC2059
      die "$(printf "$MSG_CORRUPT_REFUSED_FMT" "$backup_dir")" 1
    fi
  done

  local volumes_csv backup_profiles
  volumes_csv="$(read_env_value "${backup_dir}/manifest.env" "VOLUMES_INCLUDED" || true)"
  backup_profiles="$(read_env_value "${backup_dir}/manifest.env" "COMPOSE_PROFILES" || true)"

  # Enforce strict allowlist of known Arc/Fold volume names before any docker call.
  local listed_vols=()
  IFS=',' read -r -a listed_vols <<< "$volumes_csv"
  local vname
  for vname in "${listed_vols[@]}"; do
    [[ -z "$vname" ]] && continue
    if ! is_allowed_volume "$vname"; then
      # shellcheck disable=SC2059
      die "$(printf "$MSG_UNKNOWN_VOLUME_REFUSED_FMT" "$backup_dir" "$vname")" 1
    fi
  done

  # Enforce required Arc pair: player-one-home (keyring) + player-one-state (vault.db + SQLite DBs).
  local req_vol
  for req_vol in player-one-home player-one-state; do
    if ! csv_contains "$volumes_csv" "$req_vol" \
      || [[ ! -f "${backup_dir}/${req_vol}.tar.gz" ]] \
      || ! checksums_cover_file "${backup_dir}/SHA256SUMS" "${req_vol}.tar.gz"; then
      # shellcheck disable=SC2059
      die "$(printf "$MSG_MISSING_PAIR_REFUSED_FMT" "$backup_dir" "$req_vol")" 1
    fi
  done

  # Enforce paired Fold volumes when Fold is enabled or either Fold volume is present.
  local fold_present=0
  if csv_contains "$backup_profiles" "fold" \
    || csv_contains "$volumes_csv" "fold-data" \
    || csv_contains "$volumes_csv" "qdrant-data" \
    || [[ -f "${backup_dir}/fold-data.tar.gz" ]] \
    || [[ -f "${backup_dir}/qdrant-data.tar.gz" ]]; then
    fold_present=1
  fi

  if (( fold_present == 1 )); then
    local fvol
    for fvol in fold-data qdrant-data; do
      if ! csv_contains "$volumes_csv" "$fvol" \
        || [[ ! -f "${backup_dir}/${fvol}.tar.gz" ]] \
        || ! checksums_cover_file "${backup_dir}/SHA256SUMS" "${fvol}.tar.gz"; then
        # shellcheck disable=SC2059
        die "$(printf "$MSG_MISSING_FOLD_PAIR_REFUSED_FMT" "$backup_dir" "$fvol")" 1
      fi
    done
  fi

  # Verify SHA-256 checksums for every file in the backup before touching live state.
  if ! sha256_verify "$backup_dir"; then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_CORRUPT_REFUSED_FMT" "$backup_dir")" 1
  fi

  printf '%s\n' "$MSG_CHECKSUMS_OK"
}

# ============================================================================
# ARGUMENT PARSING
# ============================================================================

parse_args() {
  while (( $# > 0 )); do
    case "$1" in
      --dir)
        [[ $# -ge 2 ]] || die "Missing value for --dir" 2
        OPT_DIR="$2"
        shift 2
        ;;
      --yes|-y)
        OPT_YES=1
        shift
        ;;
      --skip-smoke)
        OPT_SKIP_SMOKE=1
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
      -h|--help)
        usage
        exit 0
        ;;
      -*)
        die "Unknown option: $1 (run restore.sh --help)" 2
        ;;
      *)
        if [[ -z "$OPT_BACKUP_DIR" ]]; then
          OPT_BACKUP_DIR="$1"
          shift
        else
          die "Unexpected argument: $1 (run restore.sh --help)" 2
        fi
        ;;
    esac
  done

  if [[ -z "$OPT_BACKUP_DIR" ]]; then
    usage >&2
    exit 2
  fi
}

# ============================================================================
# MAIN
# ============================================================================

main() {
  parse_args "$@"

  local backup_dir="${OPT_BACKUP_DIR%/}"
  if [[ -d "$backup_dir" ]]; then
    backup_dir="$(CDPATH='' cd -- "$backup_dir" && pwd)"
  fi
  local install_dir="${OPT_DIR%/}"
  if [[ -d "$install_dir" ]]; then
    install_dir="$(CDPATH='' cd -- "$install_dir" && pwd)"
  fi

  # 1. Fail-closed validation (completeness, required pairs, SHA-256 checksums).
  validate_backup "$backup_dir"

  # 2. Load backup metadata (project name and helper image come ONLY from the live install, never the backup).
  local backup_ver backup_ts project_name backup_env_project volumes_csv http_port public_url helper_image="$DEFAULT_BACKUP_HELPER_IMAGE"
  backup_ver="$(read_env_value "${backup_dir}/manifest.env" "ARC_VERSION" || true)"
  backup_ver="${backup_ver#v}"
  backup_ts="$(read_env_value "${backup_dir}/manifest.env" "BACKUP_CREATED_AT" || echo "unknown")"
  project_name="$(resolve_live_project_name "$install_dir")"
  backup_env_project="$(read_env_value "${backup_dir}/.env" "COMPOSE_PROJECT_NAME" || true)"
  if [[ -n "$backup_env_project" && "$backup_env_project" != "$project_name" ]]; then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_PROJECT_MISMATCH_REFUSED_FMT" "$backup_dir" "$backup_env_project" "$project_name")" 1
  fi
  # Refuse a remote Docker endpoint before prompting, pulling, or modifying volumes.
  check_remote_docker
  volumes_csv="$(read_env_value "${backup_dir}/manifest.env" "VOLUMES_INCLUDED" || true)"
  http_port="$(read_env_value "${backup_dir}/.env" "HTTP_PORT" || true)"
  if [[ ! "$http_port" =~ ^[0-9]+$ ]]; then
    http_port="8080"
  fi
  public_url="$(read_env_value "${backup_dir}/.env" "PLAYER_ONE_PUBLIC_URL" || true)"
  public_url="${public_url%/}"
  if [[ -z "$public_url" || ( "$public_url" == "http://localhost:8080" && "$http_port" != "8080" ) ]]; then
    public_url="http://localhost:${http_port}"
  fi

  if [[ -f "${install_dir}/versions.env" ]]; then
    local hi
    hi="$(read_env_value "${install_dir}/versions.env" "BACKUP_HELPER_IMAGE" || true)"
    [[ -n "$hi" ]] && helper_image="$hi"
  fi

  # 3. Confirmation prompt (default No unless --yes).
  if (( OPT_YES == 0 && OPT_DRY_RUN == 0 )); then
    local confirm_prompt
    # shellcheck disable=SC2059
    confirm_prompt="$(printf "$MSG_CONFIRM_PROMPT_FMT" "$backup_dir" "$backup_ts" "$backup_ver" "$volumes_csv")"
    if ! prompt_confirm_no_default "$confirm_prompt"; then
      printf '%s\n' "$MSG_CANCELLED"
      exit 0
    fi
  fi

  local pull_compose_args=(-f "${backup_dir}/docker-compose.yml")
  if [[ -f "${install_dir}/docker-compose.override.yml" ]]; then
    pull_compose_args+=(-f "${install_dir}/docker-compose.override.yml")
  fi

  if (( OPT_DRY_RUN == 1 )); then
    if [[ -f "${install_dir}/docker-compose.override.yml" ]]; then
      printf '[dry-run] pre-pull images from %q and %q for v%s\n' \
        "${backup_dir}/docker-compose.yml" "${install_dir}/docker-compose.override.yml" "$backup_ver"
    else
      printf '[dry-run] pre-pull images from %q for v%s\n' "${backup_dir}/docker-compose.yml" "$backup_ver"
    fi
    printf '[dry-run] stop fold -> qdrant -> rest in %q\n' "$install_dir"
    printf '[dry-run] restore .env, docker-compose.yml, versions.env, and volumes (%s)\n' "$volumes_csv"
    printf '[dry-run] (cd %q && docker compose up -d)\n' "$install_dir"
    if (( OPT_SKIP_SMOKE == 0 )); then
      printf '[dry-run] (cd %q && ./smoke-check.sh)\n' "$install_dir"
    fi
    exit 0
  fi

  # 4. Pre-pull the backup's pinned images BEFORE stopping or wiping current volumes.
  if ! run_compose "${pull_compose_args[@]}" --env-file "${backup_dir}/.env" pull; then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_PULL_FAILED_FMT" "$backup_ver")" 1
  fi

  docker image inspect "$helper_image" >/dev/null 2>&1 || docker pull -q "$helper_image" >/dev/null

  # 4b. Pre-verify every tar.gz archive can be read cleanly BEFORE stopping the stack or wiping any volume.
  local vol_list=()
  IFS=',' read -r -a vol_list <<< "$volumes_csv"
  local vol_short
  for vol_short in "${vol_list[@]}"; do
    [[ -z "$vol_short" ]] && continue
    local archive_name="${vol_short}.tar.gz"
    if ! docker run --rm \
      -v "${backup_dir}:/src:ro" \
      "$helper_image" \
      tar tzf "/src/${archive_name}" >/dev/null; then
      # shellcheck disable=SC2059
      die "$(printf "$MSG_ARCHIVE_TEST_FAILED_FMT" "$backup_dir" "$archive_name")" 1
    fi
  done

  RESTORE_TRAP_BACKUP_DIR="$backup_dir"
  RESTORE_TRAP_INSTALL_DIR="$install_dir"
  RESTORE_IN_PROGRESS=1

  # 5. Stop running stack cleanly (fold -> qdrant -> rest).
  if [[ -f "${install_dir}/docker-compose.yml" ]]; then
    (
      cd "$install_dir"
      run_compose --profile fold stop fold >/dev/null 2>&1 || true
      run_compose --profile fold stop qdrant >/dev/null 2>&1 || true
      run_compose --profile fold --profile voice-bot stop >/dev/null 2>&1 || true
    )
  fi

  printf '%s\n' "$MSG_RESTORING"

  # 6. Keep a copy of the previous .env before overwriting (created 0600 from the start).
  local prev_env_copy=""
  local now_ts
  now_ts="$(date -u +%Y%m%dT%H%M%SZ)"
  if [[ -f "${install_dir}/.env" ]]; then
    prev_env_copy="${install_dir}/.env.pre-restore.${now_ts}"
    (
      umask 077
      install -m 600 "${install_dir}/.env" "$prev_env_copy"
    )
  fi

  # 7. Restore config files (never overwrite live versions.env from an untrusted backup).
  (
    umask 077
    mkdir -p "$install_dir"
    if [[ -L "${install_dir}/.env" ]]; then
      [[ -e "${install_dir}/.env" ]] && chmod 600 "${install_dir}/.env"
      cp "${backup_dir}/.env" "${install_dir}/.env"
      chmod 600 "${install_dir}/.env"
    else
      install -m 600 "${backup_dir}/.env" "${install_dir}/.env"
    fi
  )
  cp "${backup_dir}/docker-compose.yml" "${install_dir}/docker-compose.yml"

  # 8. Clear and extract every backed-up volume.
  for vol_short in "${vol_list[@]}"; do
    [[ -z "$vol_short" ]] && continue
    local vol_full="${project_name}_${vol_short}"
    local archive_name="${vol_short}.tar.gz"
    docker volume create "$vol_full" >/dev/null
    docker run --rm \
      -v "${vol_full}:/dst" \
      -v "${backup_dir}:/src:ro" \
      "$helper_image" \
      sh -c 'find /dst -mindepth 1 -maxdepth 1 -exec rm -rf {} + && tar xzf "/src/$1" -C /dst' -- "$archive_name"
  done

  # 9. Start restored stack and smoke-check.
  # shellcheck disable=SC2059
  printf "$MSG_STARTING_FMT\n" "$backup_ver"
  (
    cd "$install_dir"
    run_compose up -d
  )

  RESTORE_IN_PROGRESS=0

  if (( OPT_SKIP_SMOKE == 0 )); then
    printf '%s\n' "$MSG_SMOKE"
    if ! (
      cd "$install_dir"
      ./smoke-check.sh
    ); then
      # shellcheck disable=SC2059
      die "$(printf "$MSG_SMOKE_FAILED_FMT" "$backup_dir" "$install_dir")" 1
    fi
  fi

  # shellcheck disable=SC2059
  printf "$MSG_SUCCESS_FMT\n" "$backup_ver" "$public_url" "${prev_env_copy:-<none>}"
}

main "$@"
