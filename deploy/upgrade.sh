#!/usr/bin/env bash
# Self-hosted Arc one-step upgrade with optional full backup (Arc + Fold Community).
#
# Usage:
#   ./upgrade.sh <version> [--backup | --no-backup] [--restore <backup-dir>]
#   (add --fold-gemini-key-file <path>, --fold-openrouter-key-file <path> or
#   --fold-ollama-url <url> when this Arc has no embedding provider for Fold yet)
#   ./upgrade.sh --switch-embedding-provider <one provider flag> [--yes]
#   ./upgrade.sh --rebuild-embeddings [--yes]
#
# Sends no telemetry. Refuses "latest". Refuses downgrades without --restore.

set -euo pipefail
# Never trace: a `bash -x upgrade.sh` would print an API key read from a key file.
set +x

# ============================================================================
# USER-FACING STRINGS (kept in one place for review and edits)
# ============================================================================

MSG_LATEST_REFUSED='Error: "latest" is not allowed. Pass a pinned release version, for example:
  ./upgrade.sh <version>'

MSG_INVALID_VERSION_FMT='Error: invalid version "%s". Pass a release version such as vX.Y.Z or X.Y.Z.'

MSG_ALREADY_RUNNING_FMT='Arc is already running v%s. Nothing to do.
To re-pull and recreate containers anyway, pass --force.'

MSG_RECOVERING_STACK_FMT='Arc v%s is already in .env, but the stack is not running cleanly. Bringing it up and running the smoke check...'
MSG_RECOVER_SUCCESS_FMT='Arc v%s is running again.
Open Arc at: %s'
MSG_RECOVER_FAIL_FMT='Could not bring Arc v%s back up: %s.

To inspect the problem:
  cd %s
  docker compose ps
  docker compose logs --tail 100 gateway
  ./smoke-check.sh'

MSG_DOWNGRADE_REFUSED_FMT='Refusing to downgrade from v%s to v%s.
Database changes only go forward; going back needs a backup taken before you upgraded.

To roll back to v%s using an existing backup, run:
  ./upgrade.sh v%s --restore <backup-dir>
or:
  ./restore.sh <backup-dir>'

MSG_RESTORE_VERSION_MISMATCH_FMT='Refusing to restore: %s is from v%s, not v%s.
Pass a backup taken on v%s, or run ./restore.sh %s directly to restore v%s.'

MSG_HEADER_ARC_FMT='Arc upgrade: v%s -> v%s'
MSG_INTERRUPTED_FMT='Interrupted: nothing was replaced; Arc v%s is as it was.'
MSG_INTERRUPTED_RESTARTED_FMT='Interrupted during the backup: nothing was replaced, and Arc v%s was started again. The unfinished backup folder is marked incomplete and cannot be restored.'
MSG_INTERRUPTED_AFTER_APPLY_FMT='Interrupted: Arc v%s was already applied and started, so that step was finished; the smoke check was skipped. Check it with: ./smoke-check.sh
Your previous .env was saved at: %s'

MSG_FOLD_EMBEDDING_MISSING_FMT='Error: this Arc has no embedding provider for its memory search (Fold), so the upgrade stops here. Nothing was changed.
Re-run with one:
  ./upgrade.sh %s --fold-gemini-key-file <path>   (a free key: https://aistudio.google.com/apikey)
  ./upgrade.sh %s --fold-openrouter-key-file <path>
  ./upgrade.sh %s --fold-ollama-url http://host.docker.internal:11434'
MSG_FOLD_EMBEDDING_BOTH='Choose one embedding provider for Fold: pass only one of --fold-gemini-key-file, --fold-openrouter-key-file or --fold-ollama-url.'
MSG_FOLD_EMBEDDING_KEY_FILE_UNREADABLE_FMT='Cannot read Fold embedding key file: %s'
MSG_FOLD_EMBEDDING_KEY_FILE_EMPTY_FMT='Fold embedding key file is empty: %s'
MSG_FOLD_OLLAMA_URL_INVALID_FMT='Invalid Ollama URL "%s": use http://host:port or https://host:port.'
MSG_FOLD_EMBEDDING_SWITCH_REFUSED_FMT='Error: this Arc'"'"'s Fold already uses %s for embeddings. Moving to another provider needs its index rebuilt, so a version upgrade does not do it. Nothing was changed.
To switch, run ./upgrade.sh --switch-embedding-provider with the new provider'"'"'s flag. To keep %s, re-run without the provider flag (or pass a new key for the same provider).'

MSG_SWITCH_NEEDS_FLAG='Error: --switch-embedding-provider needs the new provider: pass one of --fold-gemini-key-file <path>, --fold-openrouter-key-file <path> or --fold-ollama-url <url>.'
MSG_SWITCH_NO_VERSION='Error: --switch-embedding-provider and --rebuild-embeddings take no version. Upgrade first, then switch.'
MSG_SWITCH_NO_CURRENT='Error: this Arc'"'"'s Fold has no embedding provider yet, so there is nothing to switch from. Add one at your next upgrade with the same flag (./upgrade.sh <version> --fold-...), or put it in .env and run: docker compose up -d'
MSG_SWITCH_SAME_FMT='Error: this Arc'"'"'s Fold already uses %s for embeddings, so there is nothing to switch. Nothing was changed.
For a new key for %s, pass it at your next upgrade (./upgrade.sh <version> with the same flag). If an earlier switch stopped before its rebuild finished, run: ./upgrade.sh --rebuild-embeddings'
MSG_SWITCH_FOLD_DOWN='Error: Fold is not answering, so its embedding provider can'"'"'t be switched. Start Arc (docker compose up -d), check ./smoke-check.sh, then try again. Nothing was changed.'
MSG_SWITCH_READ_FAILED='Error: could not read Fold'"'"'s projects (GET /projects). Nothing was changed.'
MSG_SWITCH_CONFIRM_FMT='Switching Fold from %s to %s rebuilds the memory search vectors of %s project(s) and keeps Fold'"'"'s data. Unchanged files: embedding calls only. Files that changed since they were indexed, or that failed before, are re-indexed, which also calls your language model. Memory search finds nothing in a project until its rebuild has finished. Continue? [y/N] '
MSG_REBUILD_CONFIRM_FMT='Rebuilding the memory search vectors of %s project(s) with %s. Unchanged files: embedding calls only. Files that changed since they were indexed, or that failed before, are re-indexed, which also calls your language model. Continue? [y/N] '
MSG_SWITCH_NEEDS_YES='Error: no terminal to confirm on. Re-run with --yes to go ahead. Nothing was changed.'
MSG_SWITCH_CANCELLED='Cancelled. Nothing was changed.'
MSG_SWITCH_ESTIMATE_FAILED='Error: could not estimate the rebuild from Fold'"'"'s memories and files (GET /projects/<id>/memories). Nothing was changed.'
MSG_REBUILD_ESTIMATING='Estimating what the rebuild sends (this reads every indexed file once)...'
MSG_REBUILD_ESTIMATE_FMT='Estimated tokens: up to about %s to %s (the provider'"'"'s own count may differ), sent to %s (%s in .env).'
MSG_REBUILD_COST_GEMINI_FMT='Cost at published prices: %s on a paid Gemini key (US$%s per million tokens); no charge on the free tier, within its limits.'
MSG_REBUILD_COST_OPENROUTER_FMT='Cost at published prices: %s (US$%s per million tokens).'
MSG_REBUILD_COST_OLLAMA='Runs on your Ollama: no API cost.'
MSG_REBUILD_ESTIMATE_DETAIL_FMT='Estimate detail: %s bytes to send; per-row cap: %s; Fold %s; keywords estimated, ≤%s B per file summary; agent metadata estimated, ≤%s B per agent row.'
MSG_REBUILD_STOPPING='Stopping: cancelling the rebuild...'
MSG_REBUILD_CANCELLED_FMT='Cancelled the rebuild of %s project(s), so Fold makes no further embedding calls for them (jobs: %s). Start it again with: ./upgrade.sh --rebuild-embeddings'
MSG_REBUILD_CANCEL_UNCONFIRMED_FMT='Warning: could not confirm these rebuild jobs were cancelled, and Fold may keep making embedding calls for them: %s. Check docker compose logs fold, and cancel them as README, "Changing the embedding provider" shows.'
MSG_REBUILD_START_FAILED_FMT='Error: Fold did not start the rebuild of project %s.'
MSG_SWITCH_NO_DRY_RUN='Error: --dry-run does not cover --switch-embedding-provider or --rebuild-embeddings. Nothing was changed.'
MSG_REBUILD_NO_PROVIDER_FLAG='Error: --rebuild-embeddings uses the current provider and takes no provider flag. To move to another provider, use --switch-embedding-provider.'
MSG_SWITCH_REMOVE_FAILED='Error: Fold did not remove its old embedding provider. Nothing else was changed; try again.'
MSG_SWITCH_STEP_REMOVE='Removing Fold'"'"'s old embedding provider...'
MSG_SWITCH_STEP_WIPE='Stopping Fold and qdrant and removing the old vectors (qdrant-data only; Fold'"'"'s data is kept)...'
MSG_SWITCH_STEP_ENV_FMT='Writing the new provider to %s (previous copy: %s)...'
MSG_SWITCH_STEP_START='Starting Fold with the new provider...'
MSG_SWITCH_START_FAILED='Error: containers did not start or Fold did not come back. Check docker compose logs fold, then finish with: ./upgrade.sh --rebuild-embeddings'
MSG_REBUILD_STEP_FMT='Rebuilding vectors for %s project(s)...'
MSG_REBUILD_PROGRESS_FMT='  %s of %s project(s) rebuilt'
MSG_SWITCH_DONE_FMT='Done: Fold now uses %s for embeddings, and the vectors of %s project(s) were rebuilt.'
MSG_REBUILD_DONE_FMT='Done: the vectors of %s project(s) were rebuilt.'
MSG_REBUILD_INCOMPLETE_FMT='Error: %s project(s) did not finish rebuilding (failed, or still waiting after %s seconds). Memory search in those projects stays thin.
Check docker compose logs fold, then run again: ./upgrade.sh --rebuild-embeddings'
MSG_REBUILD_REINDEX_WAIT_FMT='Waiting for Fold'"'"'s follow-up reindex on %s project(s) (%s %s in %s %s %s being re-indexed)...'
MSG_REBUILD_REINDEX_STILL_RUNNING_FMT='Note: Fold'"'"'s follow-up reindex is still running on %s project(s).'
MSG_REBUILD_REINDEXING_FMT='Project %s: %s %s in %s %s %s being re-indexed.'
MSG_REBUILD_CHECK_TIMED_OUT_FMT='Note: the rebuild time limit was reached before %s project(s) could be re-checked.'
MSG_REBUILD_UNCHECKED_FMT='Project %s: %s %s in %s %s %s still being checked or re-indexed.'
MSG_REBUILD_DEFERRED_FMT='Project %s: %s %s in %s %s couldn'"'"'t be rebuilt; search won'"'"'t find %s until %s.
A full rebuild of this project fixes it, but re-summarises every file and spends LLM tokens as well as embeddings.
To run a full rebuild (POST /projects/%s/reindex with {"force":true}):
  %s'

MSG_PREFLIGHT_RAM_FMT='Memory check failed: found %s GB RAM; Arc requires at least 8 GB.
No upgrade changes were applied. To continue anyway, re-run with --force-preflight.'
MSG_PREFLIGHT_DISK_FMT='Disk space check failed: found %s GB free in %s; Arc requires at least 15 GB.
No upgrade changes were applied. Free up space, or re-run with --force-preflight.'
MSG_STATE_DISK_SHORT_FMT='Not enough free space on the disk that holds Arc'"'"'s data (Docker volume %s): %s MB free, about %s MB needed.
Before a release changes a database, Arc copies it on that disk, and it does not start without room for the copy.'
MSG_STATE_DISK_STOP_FMT='Your running Arc v%s installation and data were not changed. Free up space on that disk, or re-run with --force-preflight.'
MSG_STATE_DISK_UNKNOWN_FMT='Note: could not check the free space on the disk that holds Arc'"'"'s data (Docker volume %s).'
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

MSG_UPGRADE_FAIL_WITH_BACKUP_FMT='Upgrade to v%s failed: %s.

To inspect the problem:
  cd %s
  docker compose ps
  docker compose logs --tail 100 gateway

To roll back to v%s using your backup:
  cd %s
  ./restore.sh %s'

MSG_UPGRADE_FAIL_NO_BACKUP_FMT='Upgrade to v%s failed: %s.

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

MSG_REMOTE_DOCKER_REFUSED_FMT='Refusing to upgrade on a remote Docker endpoint (%s). Switch to a local Docker context (for example: docker context use default, or unset DOCKER_HOST), or re-run with --allow-remote-docker if that remote machine is where you want to upgrade Arc.'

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
OPT_ALLOW_REMOTE_DOCKER=0
OPT_FOLD_OLLAMA_URL=""
OPT_FOLD_GEMINI_KEY_FILE=""
OPT_FOLD_OPENROUTER_KEY_FILE=""
OPT_FOLD_PROVIDER_FLAGS=0
OPT_SWITCH_EMBEDDING=0
OPT_REBUILD_EMBEDDINGS=0
OPT_YES=0
OPT_VERBOSE=0

# Same thresholds as install.sh.
MIN_RAM_MIB=7500
MIN_DISK_GIB=15
# Room beside a copy of the databases, so Arc can still write once it has made them.
STATE_DISK_MARGIN_KIB=524288

TMP_WORK_DIR=""
TMP_ENV_NEW=""
# Heal jobs this run started and has not seen end (see rebuild_vectors).
SWITCH_DIR=""
HEAL_JOBS_OPEN=()

cleanup() {
  # Never leave a heal running unattended: it keeps spending on a paid key.
  if (( ${#HEAL_JOBS_OPEN[@]} > 0 )) && declare -F cancel_open_heals >/dev/null; then
    cancel_open_heals
  fi
  if [[ -n "${TMP_ENV_NEW:-}" && -e "$TMP_ENV_NEW" ]]; then
    rm -f "$TMP_ENV_NEW"
  fi
  if [[ -n "${TMP_WORK_DIR:-}" && -d "$TMP_WORK_DIR" ]]; then
    rm -rf "$TMP_WORK_DIR"
  fi
}
# Ctrl-C or TERM stops the upgrade (a trap that only ran cleanup let it carry on
# past the backup into the replace). Before the apply nothing has been replaced,
# and a stack the backup stopped is started again; during the apply the apply
# and restart finish first, so an install is never left half replaced.
UPGRADE_PHASE=""
UPGRADE_DIR=""
UPGRADE_CURRENT_VER=""
UPGRADE_STACK_STOPPED=0
UPGRADE_SIGNAL_PENDING=0
UPGRADE_TARGET_VER=""
UPGRADE_PRE_UPGRADE_ENV=""
UPGRADE_COMPOSE_PROFILES=""
UPGRADE_SKIP_VOICE_PULL=0
# Run "$@" inside directory $1 in its own process group (Bash job control
# `set -m`, portable to Linux and macOS Bash 3.2 with no external tools such as
# setsid). Terminal Ctrl-C / process-group TERM hits only the parent's process
# group (held by on_upgrade_signal), never the child — even when Go's docker
# compose CLI calls signal.Notify and overrides an inherited SIG_IGN.
run_in_own_pgrp() {
  local dir="$1" scrub=0 child rc=0
  shift
  if [[ "${1:-}" == "--scrub-compose-env" ]]; then
    scrub=1
    shift
  fi
  set -m
  (
    # Ignore SIGTTOU so a controlling tty with `stty tostop` cannot stop the
    # background process group on stdout/stderr writes and hang `wait`.
    trap '' TTOU
    if (( scrub == 1 )); then
      unset "${COMPOSE_UNSET_VARS[@]}"
      [[ -z "$UPGRADE_COMPOSE_PROFILES" ]] || set -- env "COMPOSE_PROFILES=${UPGRADE_COMPOSE_PROFILES}" "$@"
    fi
    cd "$dir" && exec "$@"
  ) </dev/null &
  child=$!
  set +m
  while :; do
    wait "$child" && { rc=0; break; }
    rc=$?
    kill -0 "$child" 2>/dev/null || break
  done
  return "$rc"
}

run_compose_in_own_pgrp() {
  local dir="$1"
  shift
  run_in_own_pgrp "$dir" --scrub-compose-env docker compose "$@"
}

# Remove Compose containers left stuck in "created" state (for example a
# `<hash>_arc-gateway-1` remnant from an interrupted recreate, which causes
# subsequent `docker compose up -d` and `--force` runs to fail with
# "dependency failed to start: ... has no healthcheck configured").
remove_created_containers() {
  local dir="$1" ids cid
  ids="$(trap '' INT TERM; run_compose_in_own_pgrp "$dir" ps -a --status created -q 2>/dev/null || true)"
  [[ -n "$ids" ]] || return 0
  local -a id_list=()
  while IFS= read -r cid; do
    [[ -n "$cid" ]] && id_list+=("$cid")
  done <<< "$ids"
  (( ${#id_list[@]} > 0 )) || return 0
  run_in_own_pgrp "$dir" docker rm -f "${id_list[@]}" >/dev/null 2>&1 || true
}

# Returns 0 only when the installed stack is actually up and healthy (no
# containers stuck in Created/Exited/Restarting/Dead, core services running,
# gateway not unhealthy). Used so a plain re-run after a half-applied upgrade
# recovers instead of saying "Nothing to do".
stack_is_healthy_for_noop() {
  local dir="$1" created_ids ps_out svc state health
  created_ids="$( (cd "$dir" && run_compose ps -a --status created -q) 2>/dev/null || true )"
  [[ -z "$created_ids" ]] || return 1
  ps_out="$( (cd "$dir" && run_compose ps -a --format '{{.Service}} {{.State}} {{.Health}}') 2>/dev/null || true )"
  [[ -n "$ps_out" ]] || return 1
  while read -r svc state health; do
    [[ -n "$svc" ]] || continue
    [[ "$state" == "running" ]] || return 1
    if [[ "$svc" == "gateway" && "$health" == "unhealthy" ]]; then
      return 1
    fi
  done <<< "$ps_out"
  for svc in traefik ui gateway search-indexer fold qdrant; do
    grep -q "^${svc} running" <<< "$ps_out" || return 1
  done
  return 0
}

on_upgrade_signal() {
  if [[ "$UPGRADE_PHASE" == "apply" ]]; then
    UPGRADE_SIGNAL_PENDING=1
    return 0
  fi
  trap '' INT TERM
  if [[ "$UPGRADE_PHASE" == "post-apply" ]]; then
    # shellcheck disable=SC2059
    printf "\n$MSG_INTERRUPTED_AFTER_APPLY_FMT\n" "$UPGRADE_TARGET_VER" "$UPGRADE_PRE_UPGRADE_ENV" >&2
    exit 130
  fi
  if (( UPGRADE_STACK_STOPPED == 1 )) && [[ -n "$UPGRADE_DIR" ]]; then
    run_compose_in_own_pgrp "$UPGRADE_DIR" up -d >/dev/null 2>&1 || true
    # shellcheck disable=SC2059
    printf "\n$MSG_INTERRUPTED_RESTARTED_FMT\n" "$UPGRADE_CURRENT_VER" >&2
  elif [[ -n "$UPGRADE_CURRENT_VER" ]]; then
    # shellcheck disable=SC2059
    printf "\n$MSG_INTERRUPTED_FMT\n" "$UPGRADE_CURRENT_VER" >&2
  fi
  exit 130
}
trap cleanup EXIT
trap on_upgrade_signal INT TERM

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
  --allow-remote-docker     Allow upgrading on a remote Docker endpoint (ssh:// or non-local tcp://)
  --fold-gemini-key-file <path>
                            Give Fold (Arc's memory search) a Google Gemini API key
                            from file (free tier; sends your text to Google)
  --fold-openrouter-key-file <path>
                            Give Fold an OpenRouter API key from file
  --fold-ollama-url <url>   Give Fold your own Ollama (e.g. http://host.docker.internal:11434)
                            Needed once, when this Arc has no embedding provider yet.
  --switch-embedding-provider
                            Move Fold to the provider given by one of the three flags
                            above: removes the old provider, rebuilds the vectors only
                            (qdrant-data) and keeps Fold's data. Takes no version.
  --rebuild-embeddings      Rebuild every project's vectors with the current provider
                            (finishes a switch that stopped part way). Takes no version.
  --yes                     Go ahead without the y/N question (switch and rebuild)
  --verbose                 Also print the estimate's byte total, cap and Fold version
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
    [[ -z "$UPGRADE_COMPOSE_PROFILES" ]] || exec env "COMPOSE_PROFILES=${UPGRADE_COMPOSE_PROFILES}" docker compose "$@"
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
  local tmp_dir="${TMP_WORK_DIR:-$(dirname -- "$file")}"
  local tmp_file
  tmp_file="$(umask 077 && mktemp "${tmp_dir}/.env-set.XXXXXX")"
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

detect_running_voice_bot_profile() {
  local install_dir="$1" profiles="$2" running vb_img
  [[ ",${profiles}," != *,voice-bot,* ]] || return 0
  running="$( (cd "$install_dir" && run_compose --profile voice-bot ps --services --status running) 2>/dev/null || true )"
  if grep -qx "voice-bot" <<< "$running"; then
    UPGRADE_COMPOSE_PROFILES="${profiles:+${profiles%,},}voice-bot"
    vb_img="${PLAYER_ONE_VOICE_BOT_IMAGE:-$(read_env_value "${install_dir}/.env" "PLAYER_ONE_VOICE_BOT_IMAGE" 2>/dev/null || true)}"
    if [[ -n "$vb_img" ]]; then
      UPGRADE_SKIP_VOICE_PULL=1
      printf 'Note: voice-bot is running with its own image; including it for this run only and keeping that image.\n'
    else
      printf 'Note: voice-bot is running but not in .env; including it for this run only (put COMPOSE_PROFILES=%s in .env to keep it).\n' "$UPGRADE_COMPOSE_PROFILES"
    fi
  fi
}

extract_image_tag() {
  local img="${1:-}"
  img="${img%%@*}"
  if [[ "$img" == *:* ]]; then
    local tag="${img##*:}"
    if [[ "$tag" != */* ]]; then
      printf '%s' "$tag"
      return
    fi
  fi
  printf ''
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
  UPGRADE_STACK_STOPPED=1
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

# Prints the KiB Arc's databases take, then the KiB free on their disk.
# shellcheck disable=SC2016  # expanded by the container's shell
STATE_DISK_SH='du -ck /state/*.db /state/*.db-wal 2>/dev/null | tail -n 1 | cut -f 1; df -Pk /state | tail -n 1 | tr -s " " | cut -d " " -f 4'

# Is there room for a copy of the databases where Docker keeps Arc's state? That
# disk can be another one than the install folder's, which run_preflight reads.
# Returns 1, saying what is needed, only when the disk is known to be short.
check_state_disk_space() {
  local install_dir="$1" helper_image="$2" project_name volume sizes db_kib free_kib needed_kib
  (( OPT_FORCE_PREFLIGHT == 1 )) && return 0
  project_name="$(read_env_value "${install_dir}/.env" "COMPOSE_PROJECT_NAME" || true)"
  volume="${project_name:-arc}_player-one-state"
  docker volume inspect "$volume" >/dev/null 2>&1 || return 0
  if ! docker image inspect "$helper_image" >/dev/null 2>&1; then
    docker pull -q "$helper_image" >/dev/null 2>&1 || true
  fi
  sizes="$(docker run --rm -v "${volume}:/state:ro" "$helper_image" sh -c "$STATE_DISK_SH" 2>/dev/null || true)"
  { read -r db_kib && read -r free_kib; } <<< "$sizes" || true
  if [[ ! "${db_kib:-}" =~ ^[0-9]+$ || ! "${free_kib:-}" =~ ^[0-9]+$ ]]; then
    # shellcheck disable=SC2059
    printf "$MSG_STATE_DISK_UNKNOWN_FMT\n" "$volume" >&2
    return 0
  fi
  needed_kib=$(( db_kib + STATE_DISK_MARGIN_KIB ))
  if (( free_kib < needed_kib )); then
    # shellcheck disable=SC2059
    printf "$MSG_STATE_DISK_SHORT_FMT\n" "$volume" "$(( free_kib / 1024 ))" "$(( needed_kib / 1024 ))" >&2
    return 1
  fi
}

# ============================================================================
# SWITCHING AND REBUILDING FOLD'S EMBEDDINGS
# ============================================================================
# Everything that needs Fold's admin token runs inside the fold container, which
# reads it there (ADMIN_API_KEY, .env's FOLD_TOKEN, or the gateway's file), and
# hands it to curl over stdin (-K -), so it is on no command line, host or
# container. fold-data is never touched: it holds Fold's project registrations,
# memories with no file behind them and the summaries. Only qdrant-data (the
# vectors) is rebuilt, by a heal per project: embedding calls only.
#
# A heal job ignores a project pause and resumes itself about 30 s after a rate
# limit, so it keeps spending on a paid key until it ends or is cancelled. Every
# heal started here is cancelled again on Ctrl-C, TERM or any failure.

# shellcheck disable=SC2016  # expanded by the container's shell
FOLD_SH_TOKEN='tok="${ADMIN_API_KEY:-}"; [ -n "$tok" ] || tok="${FOLD_TOKEN:-}"; [ -n "$tok" ] || tok="$(cat /run/fold-secret/token 2>/dev/null)"; [ -n "$tok" ] || { echo "Fold has no admin token" >&2; exit 3; }; api() { printf "header = \"Authorization: Bearer %s\"\n" "$tok" | curl -fsS -g --max-time 30 -K - "$@"; }'
# Removes every embedding provider row; prints one HTTP code per row.
# shellcheck disable=SC2016
FOLD_SH_REMOVE_PROVIDERS='body="$(api http://127.0.0.1:3030/providers/embedding)" || exit 4; case "$body" in "["*) ;; *) exit 4 ;; esac; for id in $(printf "%s" "$body" | grep -o "\"id\":\"[^\"]*\"" | cut -d\" -f4); do api -o /dev/null -w "%{http_code}\n" -X DELETE "http://127.0.0.1:3030/providers/embedding/$id" || exit 4; done'
# Queues a heal for project $1; prints Fold's answer (holds job_id).
# shellcheck disable=SC2016
FOLD_SH_HEAL='api -X POST "http://127.0.0.1:3030/projects/$1/heal"'
# Prints the status of job $1.
# shellcheck disable=SC2016
FOLD_SH_JOB='api "http://127.0.0.1:3030/status/jobs/$1"'
# Extracts heal.result (deferred, files_deferred), whether a follow-up reindex
# is still active, and the project name from one GET /projects/:id/status body.
# Prints US-delimited (\037): "<active>\037<deferred>\037<files_deferred>\037<pid>\037<name>".
# POSIX/mawk-compatible (the fold container is debian:bookworm-slim).
# shellcheck disable=SC2016  # an awk program
FOLD_AWK_HEAL_STATUS='
function trim_ws(s) {
  sub(/^[ \t\r\n]+/, "", s)
  sub(/[ \t\r\n]+$/, "", s)
  return s
}
function scan_str(s, pos, n,   i, ch, esc) {
  esc = 0
  for (i = pos + 1; i <= n; i++) {
    ch = substr(s, i, 1)
    if (esc) { esc = 0; continue }
    if (ch == "\\") { esc = 1; continue }
    if (ch == "\"") return i
  }
  return 0
}
function top_val(s, k,   n, i, ch, b, a, ke, key, vs, ve, bd, ad, q, esc) {
  n = length(s)
  b = 0; a = 0
  for (i = 1; i <= n; i++) {
    ch = substr(s, i, 1)
    if (ch == "\"") {
      ke = scan_str(s, i, n)
      if (ke == 0) return ""
      if (b == 1 && a == 0) {
        key = substr(s, i + 1, ke - i - 1)
        vs = ke + 1
        while (vs <= n && substr(s, vs, 1) ~ /[ \t\r\n]/) vs++
        if (substr(s, vs, 1) == ":") {
          vs++
          while (vs <= n && substr(s, vs, 1) ~ /[ \t\r\n]/) vs++
          if (key == k) {
            ch = substr(s, vs, 1)
            if (ch == "{" || ch == "[") {
              bd = 0; ad = 0; q = 0; esc = 0
              for (ve = vs; ve <= n; ve++) {
                ch = substr(s, ve, 1)
                if (q) {
                  if (esc) { esc = 0; continue }
                  if (ch == "\\") { esc = 1; continue }
                  if (ch == "\"") q = 0
                  continue
                }
                if (ch == "\"") q = 1
                else if (ch == "{") bd++
                else if (ch == "}") { bd--; if (bd == 0 && ad == 0) return substr(s, vs, ve - vs + 1) }
                else if (ch == "[") ad++
                else if (ch == "]") { ad--; if (bd == 0 && ad == 0) return substr(s, vs, ve - vs + 1) }
              }
              return ""
            } else if (ch == "\"") {
              ve = scan_str(s, vs, n)
              if (ve == 0) return ""
              return substr(s, vs, ve - vs + 1)
            } else {
              for (ve = vs; ve <= n; ve++) {
                ch = substr(s, ve, 1)
                if (ch ~ /[],}[ \t\r\n]/) break
              }
              return substr(s, vs, ve - vs)
            }
          }
          i = vs - 1
          continue
        }
      }
      i = ke
    } else if (ch == "{") b++
    else if (ch == "}") b--
    else if (ch == "[") a++
    else if (ch == "]") a--
  }
  return ""
}
function uint_val(v) { return (v ~ /^[0-9]+$/) ? (v + 0) : 0 }
function unquote(v,   n, i, ch, nx, out) {
  n = length(v)
  if (n < 2 || substr(v, 1, 1) != "\"" || substr(v, n, 1) != "\"") return ""
  out = ""
  for (i = 2; i < n; i++) {
    ch = substr(v, i, 1)
    if (ch == "\\" && i + 1 < n) {
      i++
      nx = substr(v, i, 1)
      if (nx == "\"" || nx == "\\" || nx == "/") out = out nx
      else if (nx == "t" || nx == "r" || nx == "n") out = out " "
      else out = out "\\" nx
    } else {
      out = out ch
    }
  }
  return out
}
function reindex_running(arr,   n, i, ch, q, esc, d, start, it, jt, st) {
  if (substr(arr, 1, 1) != "[") return 0
  n = length(arr); q = 0; esc = 0; d = 0; start = 0
  for (i = 1; i <= n; i++) {
    ch = substr(arr, i, 1)
    if (q) {
      if (esc) { esc = 0; continue }
      if (ch == "\\") { esc = 1; continue }
      if (ch == "\"") q = 0
      continue
    }
    if (ch == "\"") { q = 1; continue }
    if (ch == "{") {
      if (d == 0) start = i
      d++
    } else if (ch == "}") {
      d--
      if (d == 0 && start > 0) {
        it = substr(arr, start, i - start + 1)
        jt = unquote(top_val(it, "job_type"))
        st = unquote(top_val(it, "status"))
        if (jt == "reindex_repo" && (st == "pending" || st == "running" || st == "retry")) return 1
        start = 0
      }
    }
  }
  return 0
}
{ s = s $0 "\n" }
END {
  pid = ENVIRON["FOLD_PID"]
  gsub(/[\037\r\n]/, "", pid)
  heal = top_val(s, "heal")
  res = (substr(heal, 1, 1) == "{") ? top_val(heal, "result") : ""
  deferred = (substr(res, 1, 1) == "{") ? uint_val(top_val(res, "deferred")) : 0
  files_def = (substr(res, 1, 1) == "{") ? uint_val(top_val(res, "files_deferred")) : 0
  idx = top_val(s, "indexing")
  active = (substr(idx, 1, 1) == "{" && top_val(idx, "in_progress") == "true") ? 1 : 0
  if (!active) active = reindex_running(top_val(s, "recent_jobs"))
  proj = top_val(s, "project")
  pname = (substr(proj, 1, 1) == "{") ? unquote(top_val(proj, "name")) : ""
  gsub(/[\037\t\r\n]+/, " ", pname)
  pname = trim_ws(pname)
  printf "%d\037%d\037%d\037%s\037%s\n", active, deferred, files_def, pid, pname
}'
# Reads GET /projects/:id/status for every project id given; $1 is FOLD_AWK_HEAL_STATUS.
# Passes pid via FOLD_PID (ENVIRON) so backslashes in pid are never interpreted by awk -v.
# shellcheck disable=SC2016
FOLD_SH_HEAL_STATUS='prog="$1"; shift; for pid in "$@"; do body="$(api "http://127.0.0.1:3030/projects/$pid/status" 2>/dev/null)" || continue; printf "%s\n" "$body" | FOLD_PID="$pid" awk "$prog"; done'
# Checks GET /projects/:id/jobs for active (pending/running/retry/paused)
# reindex_repo jobs for each project id. Prints US-delimited (\037):
# "<active>\037<pid>" (1 when any reindex_repo job is active or on HTTP error,
# 0 when jobs is empty).
# shellcheck disable=SC2016
FOLD_SH_REINDEX_ACTIVE='sep="$(printf "\037")"; for pid in "$@"; do body="$(api "http://127.0.0.1:3030/projects/$pid/jobs?job_type=reindex_repo&status=active&limit=100" 2>/dev/null)" || { printf "1%s%s\n" "$sep" "$pid"; continue; }; case "$body" in *"\"jobs\":[]"*) printf "0%s%s\n" "$sep" "$pid" ;; *"\"jobs\":["*) printf "1%s%s\n" "$sep" "$pid" ;; *) printf "1%s%s\n" "$sep" "$pid" ;; esac; done'
# Cancels each job given, then reads it back; prints "<job> <status>" per job.
# shellcheck disable=SC2016
FOLD_SH_CANCEL='for j in "$@"; do api -o /dev/null -X POST "http://127.0.0.1:3030/status/jobs/$j/cancel" 2>/dev/null; st="$(api "http://127.0.0.1:3030/status/jobs/$j" 2>/dev/null | grep -o "\"status\":\"[a-z_]*\"" | head -n 1 | cut -d\" -f4)"; printf "%s %s\n" "$j" "${st:-unknown}"; done'

SWITCH_FOLD_WAIT_S="${ARC_SWITCH_FOLD_WAIT_S:-180}"
REBUILD_TIMEOUT_S="${ARC_REBUILD_TIMEOUT_S:-3600}"
REBUILD_POLL_S="${ARC_REBUILD_POLL_S:-5}"

# Heal jobs started by this run and not yet seen to end; cancelled on any exit
# that comes before they all end.

# Runs a shell snippet in the fold container (stdin closed): fold_sh <dir> <snippet> [args].
fold_sh() {
  local dir="$1" snippet="$2"
  shift 2
  (cd "$dir" && run_compose exec -T fold sh -c "${FOLD_SH_TOKEN}; ${snippet}" sh "$@" </dev/null)
}

fold_answers() {
  (cd "$1" && run_compose exec -T fold curl -sf --max-time 10 http://127.0.0.1:3030/health >/dev/null 2>&1 </dev/null)
}

wait_for_fold() {
  local dir="$1" deadline=$((SECONDS + SWITCH_FOLD_WAIT_S))
  while ! fold_answers "$dir"; do
    (( SECONDS < deadline )) || return 1
    sleep 2
  done
}

# Cancels every open heal job and says which; run from the EXIT, INT and TERM paths.
cancel_open_heals() {
  (( ${#HEAL_JOBS_OPEN[@]} > 0 )) || return 0
  local -a jobs=("${HEAL_JOBS_OPEN[@]}")
  HEAL_JOBS_OPEN=()
  local result line job status cancelled=() unconfirmed=()
  result="$(fold_sh "$SWITCH_DIR" "$FOLD_SH_CANCEL" "${jobs[@]}" 2>/dev/null || true)"
  for job in "${jobs[@]}"; do
    line="$(grep -m 1 "^${job} " <<< "$result" || true)"
    status="${line#* }"
    case "$status" in
      cancelled|completed|failed) cancelled+=("$job") ;;
      *) unconfirmed+=("$job") ;;
    esac
  done
  if (( ${#cancelled[@]} > 0 )); then
    # shellcheck disable=SC2059
    printf "$MSG_REBUILD_CANCELLED_FMT\n" "${#cancelled[@]}" "${cancelled[*]}" >&2
  fi
  if (( ${#unconfirmed[@]} > 0 )); then
    # shellcheck disable=SC2059
    printf "$MSG_REBUILD_CANCEL_UNCONFIRMED_FMT\n" "${unconfirmed[*]}" >&2
  fi
}

on_rebuild_signal() {
  trap - INT TERM
  printf '\n%s\n' "$MSG_REBUILD_STOPPING" >&2
  cancel_open_heals
  exit 130
}

confirm_or_stop() {
  local prompt="$1" reply=""
  (( OPT_YES == 1 )) && return 0
  if [[ -t 0 ]]; then
    read -r -p "$prompt" reply || reply=""
  elif ( exec </dev/tty ) 2>/dev/null; then
    printf '%s' "$prompt" > /dev/tty
    read -r reply < /dev/tty || reply=""
  else
    die "$MSG_SWITCH_NEEDS_YES" 2
  fi
  case "$reply" in
    [Yy]|[Yy][Ee][Ss]) return 0 ;;
  esac
  printf '%s\n' "$MSG_SWITCH_CANCELLED"
  exit 1
}

# 1234567 -> 1,234,567
with_commas() {
  local n="$1" out=""
  while (( ${#n} > 3 )); do
    out=",${n: -3}${out}"
    n="${n:0:${#n}-3}"
  done
  printf '%s%s' "$n" "$out"
}

# --- Estimating what a rebuild sends -----------------------------------------
# Computed the way Fold's heal builds each row's embedding input (Fold Community
# services/indexer.rs bounded_embedding_text and services/memory.rs
# rebuild_file_embed_source + build_embedding_text):
#   - Text part T:
#     * chunk row (source=file with chunk_index): when capped (Fold >=
#       FOLD_HEAL_CAP_SINCE), chunk + "\n\n" + summary if <= 12,288 B, else
#       chunk alone if <= 12,288 B, else 12,288 B; when uncapped, chunk + summary;
#     * any other row (file summary, raw content, agent, git): stored content,
#       capped at 12,288 B when capped; index skip markers send nothing.
#   - Full input: "\n"-join of T, context, space-joined keywords, space-joined
#     tags, and title (each only when present). GET /projects/:id/memories
#     returns title and tags, and omits context/keywords in Fold 0.6.3; we read
#     context and keywords when present and synthesize Fold's context for file
#     rows ("Chunk i of N: path", "Source file: path (N chunks, B bytes)", or
#     "Source file: path (raw content, no chunks)") when absent.
# It is an upper estimate: rows whose file changed since indexing are counted
# although the heal defers them.
FOLD_HEAL_CAP_BYTES=12288
# The first Fold release whose heal caps each row (bump to its final version).
FOLD_HEAL_CAP_SINCE="0.6.3-practice.5"
# Fixed allowance for keywords + "\n" on each multi-chunk file-summary row
# (is_file_summary == true with chunk_count > 1): Fold's MemoryResponse API at
# 00b214f does not expose keywords, and the prompts ask for at most 15 terms
# (about 465 B). Chunk rows have no keywords (indexer.rs:3187).
FOLD_KEYWORDS_ALLOWANCE_BYTES=512
# Fixed allowance for context + keywords (plus their "\n" separators) on each
# agent memory row (source == "agent") when omitted by Fold's MemoryResponse API
# at 00b214f. Fold's agent-row analysis is a single LLM call capped at 800
# output tokens (memory.rs ~445/450), giving at most ~3,000 B in English (dense
# non-Latin scripts can exceed this). Tags and title are in MemoryResponse and
# counted exactly.
FOLD_AGENT_META_ALLOWANCE_BYTES=3200
# Where the fold container sees the workspaces; the estimate reads no file
# outside it.
FOLD_WORKSPACES_MOUNT="${ARC_FOLD_WORKSPACES_MOUNT:-/player-one/workspaces/}"

# Rows from one page of GET /projects/:id/memories (one JSON body per line):
# "<kind>\t<full_path>\t<line_start>\t<line_end>\t<content_bytes>\t<meta_bytes>\t<has_ctx>\t<chunk_num>\t<rel_path>\t<pseq>"
# where kind is C (chunk), F (file summary), R (raw content) or N (other).
# shellcheck disable=SC2016  # an awk program
FOLD_AWK_ROWS='
function str(o, k,   p) {
  p = "\"" k "\":\""
  if (!match(o, p "[^\"]*\"")) return ""
  return substr(o, RSTART + length(p), RLENGTH - length(p) - 1)
}
function num(o, k,   p) {
  p = "\"" k "\":"
  if (!match(o, p "[0-9]+")) return 0
  return substr(o, RSTART + length(p), RLENGTH - length(p)) + 0
}
function arr_part(o, k,   p, s, pos, tot, cnt) {
  p = "\"" k "\":[ \t]*\\["
  if (!match(o, p)) return 0
  s = substr(o, RSTART + RLENGTH)
  tot = 0; cnt = 0
  while (1) {
    sub(/^[ \t\r\n,]*/, "", s)
    if (substr(s, 1, 1) == "]" || s == "") break
    if (substr(s, 1, 1) != "\"") break
    s = substr(s, 2)
    pos = index(s, "\"")
    if (pos == 0) break
    tot += pos - 1
    cnt++
    s = substr(s, pos + 1)
  }
  if (cnt == 0) return 0
  return 1 + tot + (cnt - 1)
}
{
  line = $0
  gsub(/\\\\/, "xx", line)
  gsub(/\\"/, "xx", line)
  n = split(line, objs, /\{"id":"/)
  for (i = 2; i <= n; i++) {
    o = objs[i]
    content = str(o, "content")
    if (content == "(no indexable content)") continue
    ctx = str(o, "context")
    has_ctx = (ctx != "") ? 1 : 0
    meta = has_ctx ? (1 + length(ctx)) : 0
    has_kw = match(o, /"keywords":[ \t]*\[/)
    meta += arr_part(o, "keywords")
    meta += arr_part(o, "tags")
    title = str(o, "title")
    if (title != "") meta += 1 + length(title)
    src = str(o, "source")
    fp = str(o, "file_path")
    if (src == "file" && fp != "" && index(o, "\"chunk_index\":") > 0)
      printf "C\t%s/%s\t%d\t%d\t%d\t%d\t%d\t%d\t%s\t%s\n", root, fp, num(o, "line_start"), num(o, "line_end"), length(content), meta, has_ctx, num(o, "chunk_index"), fp, pseq
    else if (src == "file" && fp != "" && match(o, /"is_file_summary":[ \t]*true/)) {
      cc = num(o, "chunk_count")
      if (!has_kw && cc > 1) meta += kw_allow + 0
      printf "F\t%s/%s\t0\t0\t%d\t%d\t%d\t%d\t%s\t%s\n", root, fp, length(content), meta, has_ctx, cc, fp, pseq
    } else if (src == "file" && fp != "" && match(o, /"raw_content":[ \t]*true/))
      printf "R\t-\t0\t0\t%d\t%d\t%d\t0\t%s\t%s\n", length(content), meta, has_ctx, fp, pseq
    else {
      if (src == "agent" && (!has_ctx || !has_kw)) meta += agent_allow + 0
      printf "N\t-\t0\t0\t%d\t%d\t%d\t0\t-\t%s\n", length(content), meta, has_ctx, pseq
    }
  }
}'
# Sums the rows (sorted by file then project, so each file is read once, keeping
# only line lengths); prints the total bytes, or exits 4 on a read error.
# shellcheck disable=SC2016  # an awk program
FOLD_AWK_SUM='
BEGIN { FS = "\t" }
# The file named by -v map maps each row path to its resolved path (readlink -m).
# Matched by name: FNR == NR would also match every row when the map is empty.
FILENAME == map { real[$1] = $2; next }
# Reads a file only when its resolved path is inside the workspaces mount, so
# "..", an absolute file_path or an escaping symlink reads nothing (span 0).
function load(f,   k, l, r) {
  for (k in pre) delete pre[k]
  nl = 0; pre[0] = 0; fbytes = 0; loaded_file = f
  r = real[f]
  if (r == "" || index(r, prefix) != 1) return
  while ((getline l < r) > 0) { nl++; pre[nl] = pre[nl - 1] + length(l) }
  close(r)
  if (nl > 0) fbytes = pre[nl] + nl
}
function bounded_plain(b) {
  if (cap > 0 && b > cap) return cap
  return b
}
# Monotonic upper bound over all Fold chunks with 0 <= chunk.len() <= span_max
# (span_max includes line e'\''s trailing newline). Never drops below what Fold
# sends when Fold slices mid-line shorter than the whole-line span.
function bounded_chunk(span_max, sum_len,   t) {
  if (cap <= 0) {
    if (span_max <= 0) return sum_len
    return span_max + (sum_len > 0 ? 2 + sum_len : 0)
  }
  if (span_max <= 0) return (sum_len > cap) ? cap : sum_len
  if (sum_len > 0 && sum_len + 2 <= cap) {
    t = span_max + 2 + sum_len
    return (t > cap) ? cap : t
  }
  return (span_max > cap) ? cap : span_max
}
function flush_group(   i, c_cnt, max_c, nchunks, s, e, span, t, fn, ctx_b) {
  if (gn <= 0) return
  if (g_file != loaded_file) load(g_file)
  c_cnt = 0; max_c = 0
  for (i = 1; i <= gn; i++) {
    if (g_kind[i] == "C") {
      c_cnt++
      if (g_cnum[i] + 1 > max_c) max_c = g_cnum[i] + 1
    } else if (g_kind[i] == "F") {
      if (g_cnum[i] > max_c) max_c = g_cnum[i]
    }
  }
  nchunks = (c_cnt > max_c) ? c_cnt : max_c
  if (nchunks < 1) nchunks = 1
  for (i = 1; i <= gn; i++) {
    if (g_kind[i] == "C") {
      s = g_s[i]; e = g_e[i]; span = 0
      if (e > nl) e = nl
      if (s >= 1 && e >= s) span = pre[e] - pre[s - 1] + (e - s) + 1
      t = bounded_chunk(span, g_clen[i])
      # "\nChunk <i+1> of <N>: <fp>" = 1 + 12 + digits(i+1) + digits(N) + len(fp)
      ctx_b = g_hctx[i] ? 0 : (1 + 12 + length((g_cnum[i] + 1) "") + length(nchunks "") + length(g_fp[i]))
      total += t + g_meta[i] + ctx_b
    } else {
      t = bounded_plain(g_clen[i])
      fn = (g_cnum[i] > 0) ? g_cnum[i] : nchunks
      # "\nSource file: <fp> (<N> chunks, <B> bytes)" = 1 + 31 + len(fp) + digits(N) + digits(B)
      ctx_b = g_hctx[i] ? 0 : (1 + 31 + length(g_fp[i]) + length(fn "") + length(fbytes ""))
      total += t + g_meta[i] + ctx_b
    }
  }
  gn = 0
}
$1 == "ERR" { err = 1; next }
$1 == "N" { total += bounded_plain($5 + 0) + ($6 + 0); next }
$1 == "R" {
  # "\nSource file: <fp> (raw content, no chunks)" = 1 + 38 + len(fp)
  r_ctx = ($7 + 0) ? 0 : (1 + 38 + length($9))
  total += bounded_plain($5 + 0) + ($6 + 0) + r_ctx
  next
}
$1 == "C" || $1 == "F" {
  if (gn > 0 && ($2 != g_file || $10 != g_pseq)) flush_group()
  g_file = $2; g_pseq = $10; gn++
  g_kind[gn] = $1; g_s[gn] = $3 + 0; g_e[gn] = $4 + 0
  g_clen[gn] = $5 + 0; g_meta[gn] = $6 + 0; g_hctx[gn] = $7 + 0
  g_cnum[gn] = $8 + 0; g_fp[gn] = $9
}
END { flush_group(); if (err) exit 4; printf "%d\n", total }'
# In the fold container: $1 rows program, $2 sum program, $3 cap (0 = none),
# $4 the workspaces mount, $5 keywords allowance per multi-chunk file summary,
# $6 metadata allowance per agent row, then project id and root path pairs.
# Only the total and progress lines leave.
# shellcheck disable=SC2016  # expanded by the container's shell
FOLD_SH_ESTIMATE='export LC_ALL=C; rows="$1"; sum="$2"; cap="$3"; prefix="$4"; kw_allow="$5"; agent_allow="$6"; shift 6; all=$(($# / 2)); n=0; tab="$(printf "\t")"
work="$(mktemp -d)" || exit 4
trap "rm -rf \"\$work\"" EXIT
trap "exit 4" INT TERM
while [ $# -ge 2 ]; do
  pid="$1"; root="$2"; shift 2; n=$((n + 1)); off=0
  while :; do
    body="$(api "http://127.0.0.1:3030/projects/$pid/memories?limit=100&offset=$off")" || { echo ERR; break 2; }
    case "$body" in *"\"memories\":["*) ;; *) echo ERR; break 2 ;; esac
    case "$body" in *"\"memories\":[]"*) break ;; esac
    printf "%s\n" "$body" | awk -v root="$root" -v pseq="$n" -v kw_allow="$kw_allow" -v agent_allow="$agent_allow" "$rows" || { echo ERR; break 2; }
    off=$((off + 100))
  done
  printf "  estimating: %s of %s project(s) read\n" "$n" "$all" >&2
done > "$work/rows"
grep "^[CF]" "$work/rows" | cut -f2 | sort -u > "$work/paths" || echo ERR >> "$work/rows"
xargs -d "\n" -r readlink -m -- < "$work/paths" > "$work/real" || echo ERR >> "$work/rows"
paste "$work/paths" "$work/real" > "$work/map" || echo ERR >> "$work/rows"
{ sort -t "$tab" -k2,2 -k10,10n "$work/rows" || echo ERR; } | awk -v cap="$cap" -v prefix="$prefix" -v map="$work/map" "$sum" "$work/map" -'

# Project id and root path from one page of GET /projects: "<id> <root>", with
# "-" for a project that has no root path (it is still estimated and healed).
# shellcheck disable=SC2016  # an awk program
FOLD_AWK_PROJECTS='
{
  line = $0
  gsub(/\\\\/, "xx", line)
  gsub(/\\"/, "xx", line)
  n = split(line, objs, /\{"id":"/)
  for (i = 2; i <= n; i++) {
    o = objs[i]
    id = substr(o, 1, index(o, "\"") - 1)
    root = "-"
    if (match(o, /"root_path":"[^"]*"/)) {
      r = substr(o, RSTART + 13, RLENGTH - 14)
      if (r != "") root = r
    }
    if (id != "") print id, root
  }
}'
# Every project, all pages; $1 is FOLD_AWK_PROJECTS. Stops only on an empty page.
# shellcheck disable=SC2016
FOLD_SH_PROJECT_ROOTS='off=0; while :; do body="$(api "http://127.0.0.1:3030/projects?limit=100&offset=$off")" || exit 4; case "$body" in *"\"projects\":["*) ;; *) exit 4 ;; esac; case "$body" in *"\"projects\":[]"*) break ;; esac; printf "%s\n" "$body" | awk "$1" || exit 4; off=$((off + 100)); done'

# The Fold version this install runs: FOLD_IMAGE's tag (an untagged digest-only
# FOLD_IMAGE returns empty -> unknown/uncapped, never falling through to
# FOLD_VERSION or the compose default), else FOLD_VERSION, else compose default.
installed_fold_version() {
  local dir="$1" v
  v="$(read_env_value "${dir}/.env" "FOLD_IMAGE" || true)"
  if [[ -n "$v" ]]; then
    v="$(extract_image_tag "$v")"
    printf '%s' "${v#v}"
    return 0
  fi
  v="$(read_env_value "${dir}/.env" "FOLD_VERSION" || true)"
  if [[ -z "$v" && -f "${dir}/docker-compose.yml" ]]; then
    v="$(read_compose_default "${dir}/docker-compose.yml" "FOLD_VERSION" || true)"
  fi
  printf '%s' "${v#v}"
}

# True when Fold version $1 is FOLD_HEAL_CAP_SINCE or later. practice.N is
# compared as a number (practice.10 is after practice.5); a release without a
# pre-release tag is after every pre-release of the same version. Anything else
# (unknown, or an unfamiliar tag) counts as uncapped, which estimates higher.
fold_heal_is_capped() {
  local v="$1" since="$FOLD_HEAL_CAP_SINCE" base_cmp v_pre since_pre
  [[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || return 1
  base_cmp="$(semver_cmp "${v%%-*}" "${since%%-*}")"
  [[ "$base_cmp" == "1" ]] && return 0
  [[ "$base_cmp" == "0" ]] || return 1
  v_pre=""; [[ "$v" == *-* ]] && v_pre="${v#*-}"
  since_pre=""; [[ "$since" == *-* ]] && since_pre="${since#*-}"
  [[ -n "$v_pre" ]] || return 0
  [[ -n "$since_pre" ]] || return 1
  if [[ "$v_pre" =~ ^practice\.([0-9]+)$ && "$since_pre" =~ ^practice\.([0-9]+)$ ]]; then
    local vn="${v_pre#practice.}" sn="${since_pre#practice.}"
    (( 10#$vn >= 10#$sn ))
    return
  fi
  return 1
}

# The one place bytes become tokens: from Fold's usual bytes / 4 to its own
# dense-text ratio of bytes / 1.5 (Fold Community indexer.rs). With the per-row
# cap of 12,288 bytes the high end is at most 8,192 tokens a row. Providers count
# their own way, so the line says the count may differ. Prints "<low> <high>".
token_range_from_bytes() {
  local bytes="$1"
  printf '%s %s' "$(( bytes / 4 ))" "$(( bytes * 2 / 3 ))"
}

# Published input prices, US dollars per million tokens, for the embedding model
# Fold uses by default with each key (checked 18 Dec 2026):
#   GOOGLE_API_KEY, gemini-embedding-001, paid tier: 0.15; free tier: free of charge.
#     https://aistudio.google.com/docs/pricing
#   OPENROUTER_API_KEY, openai/text-embedding-3-small: 0.02.
#     https://openrouter.ai/openai/text-embedding-3-small
EMBED_PRICE_PER_M_GOOGLE_API_KEY="0.15"
EMBED_PRICE_PER_M_OPENROUTER_API_KEY="0.02"

# The cost line for the high end of the estimate, by provider variable.
print_rebuild_cost() {
  local var="$1" tokens="$2" price cost
  case "$var" in
    GOOGLE_API_KEY) price="$EMBED_PRICE_PER_M_GOOGLE_API_KEY" ;;
    OPENROUTER_API_KEY) price="$EMBED_PRICE_PER_M_OPENROUTER_API_KEY" ;;
    *) printf '%s\n' "$MSG_REBUILD_COST_OLLAMA"; return 0 ;;
  esac
  cost="$(awk -v t="$tokens" -v p="$price" 'BEGIN { c = t * p / 1000000; if (c < 0.01) print "under US$0.01"; else printf "about US$%.2f", c }')"
  if [[ "$var" == "GOOGLE_API_KEY" ]]; then
    # shellcheck disable=SC2059
    printf "$MSG_REBUILD_COST_GEMINI_FMT\n" "$cost" "$price"
  else
    # shellcheck disable=SC2059
    printf "$MSG_REBUILD_COST_OPENROUTER_FMT\n" "$cost" "$price"
  fi
}

# Total bytes a rebuild of the projects in $2 ("<id> <root>" lines) would send.
estimate_rebuild_bytes() {
  local dir="$1" pairs="$2" cap=0 id root
  local -a args=()
  fold_heal_is_capped "$(installed_fold_version "$dir")" && cap="$FOLD_HEAL_CAP_BYTES"
  while read -r id root; do
    [[ -n "$id" ]] && args+=("$id" "$root")
  done <<< "$pairs"
  (( ${#args[@]} > 0 )) || { printf '0'; return 0; }
  local total
  total="$(fold_sh "$dir" "$FOLD_SH_ESTIMATE" "$FOLD_AWK_ROWS" "$FOLD_AWK_SUM" "$cap" "$FOLD_WORKSPACES_MOUNT" "$FOLD_KEYWORDS_ALLOWANCE_BYTES" "$FOLD_AGENT_META_ALLOWANCE_BYTES" "${args[@]}")" || die "$MSG_SWITCH_ESTIMATE_FAILED" 1
  [[ "$total" =~ ^[0-9]+$ ]] || die "$MSG_SWITCH_ESTIMATE_FAILED" 1
  printf '%s' "$total"
}

# Deferred rows from the last rebuild_vectors run (each entry US-delimited:
# "<deferred>\x1f<files_deferred>\x1f<id>\x1f<name>").
# REBUILD_REINDEXING_ROWS holds projects whose follow-up reindex_repo is still
# active; REBUILD_UNCHECKED_ROWS holds projects whose verification second heal
# could not finish before the deadline; REBUILD_DEFERRED_ROWS holds rows still
# deferred after the second heal.
REBUILD_DEFERRED_ROWS=()
REBUILD_REINDEXING_ROWS=()
REBUILD_UNCHECKED_ROWS=()

shell_quote_arg() {
  local s="$1" sq="'" rep="'\\''"
  if [[ "$s" =~ ^[A-Za-z0-9._:/-]+$ ]]; then
    printf '%s' "$s"
  else
    printf "'%s'" "${s//$sq/$rep}"
  fi
}

# After heals finish, read each project's GET /projects/:id/status (heal.result).
# For any project with deferred > 0:
#   1. Poll GET /projects/:id/jobs?job_type=reindex_repo&status=active&limit=100
#      until Fold's follow-up change-detected reindex finishes (bounded by deadline).
#      Projects still re-indexing at deadline go to REBUILD_REINDEXING_ROWS.
#   2. Once the follow-up reindex finishes, run POST /projects/:id/heal once more
#      (cheap: only touches rows still without vectors) and re-read heal.result.
#      Rows cleared by the reindex are dropped; only rows still deferred after the
#      second heal go to REBUILD_DEFERRED_ROWS.
read_heal_results() {
  local dir="$1" ids="$2" deadline="$3"
  REBUILD_DEFERRED_ROWS=()
  REBUILD_REINDEXING_ROWS=()
  REBUILD_UNCHECKED_ROWS=()
  local -a pids=()
  local pid
  while IFS= read -r pid; do
    [[ -n "$pid" ]] && pids+=("$pid")
  done <<< "$ids"
  (( ${#pids[@]} > 0 )) || return 0

  local sep=$'\x1f'
  local out active deferred files_def pname idx wpid wrow matched rem sleep_s
  local -a cand_pids=()
  local -a cand_rows=()
  out="$(fold_sh "$dir" "$FOLD_SH_HEAL_STATUS" "$FOLD_AWK_HEAL_STATUS" "${pids[@]}" 2>/dev/null || true)"
  while IFS="$sep" read -r active deferred files_def pid pname; do
    [[ -n "$pid" ]] || continue
    [[ "$deferred" =~ ^[0-9]+$ ]] || continue
    (( deferred > 0 )) || continue
    cand_pids+=("$pid")
    cand_rows+=("${deferred}${sep}${files_def}${sep}${pid}${sep}${pname}")
  done <<< "$out"
  (( ${#cand_pids[@]} > 0 )) || return 0

  local -a waiting_pids=()
  local -a waiting_rows=()
  local -a ready_pids=()
  local -a ready_rows=()
  local -a still_pids=()
  local -a still_rows=()

  # Check GET /projects/:id/jobs for active follow-up reindex_repo jobs.
  out="$(fold_sh "$dir" "$FOLD_SH_REINDEX_ACTIVE" "${cand_pids[@]}" 2>/dev/null || true)"
  for idx in "${!cand_pids[@]}"; do
    wpid="${cand_pids[$idx]}"
    wrow="${cand_rows[$idx]}"
    active="1"
    while IFS="$sep" read -r job_act jpid; do
      [[ "$jpid" == "$wpid" ]] || continue
      active="$job_act"
      break
    done <<< "$out"
    if [[ "$active" == "0" ]]; then
      ready_pids+=("$wpid")
      ready_rows+=("$wrow")
    else
      waiting_pids+=("$wpid")
      waiting_rows+=("$wrow")
    fi
  done

  if (( ${#waiting_pids[@]} > 0 && SECONDS < deadline )); then
    local sum_rows=0 sum_files=0 row_word file_word verb
    for wrow in "${waiting_rows[@]}"; do
      IFS="$sep" read -r deferred files_def _ _ <<< "$wrow"
      sum_rows=$((sum_rows + deferred))
      sum_files=$((sum_files + files_def))
    done
    row_word="rows"; verb="are"; (( sum_rows == 1 )) && { row_word="row"; verb="is"; }
    file_word="files"; (( sum_files == 1 )) && file_word="file"
    # shellcheck disable=SC2059
    printf "$MSG_REBUILD_REINDEX_WAIT_FMT\n" \
      "${#waiting_pids[@]}" "$(with_commas "$sum_rows")" "$row_word" "$(with_commas "$sum_files")" "$file_word" "$verb"
    while (( ${#waiting_pids[@]} > 0 && SECONDS < deadline )); do
      rem=$((deadline - SECONDS))
      sleep_s="$REBUILD_POLL_S"
      if [[ "$sleep_s" =~ ^[0-9]+$ ]] && (( sleep_s > rem )); then
        sleep_s="$rem"
      fi
      sleep "$sleep_s"
      out="$(fold_sh "$dir" "$FOLD_SH_REINDEX_ACTIVE" "${waiting_pids[@]}" 2>/dev/null || true)"
      still_pids=()
      still_rows=()
      for idx in "${!waiting_pids[@]}"; do
        wpid="${waiting_pids[$idx]}"
        wrow="${waiting_rows[$idx]}"
        active="1"
        while IFS="$sep" read -r job_act jpid; do
          [[ "$jpid" == "$wpid" ]] || continue
          active="$job_act"
          break
        done <<< "$out"
        if [[ "$active" == "0" ]]; then
          ready_pids+=("$wpid")
          ready_rows+=("$wrow")
        else
          still_pids+=("$wpid")
          still_rows+=("$wrow")
        fi
      done
      if (( ${#still_pids[@]} > 0 )); then
        waiting_pids=("${still_pids[@]}")
        waiting_rows=("${still_rows[@]}")
      else
        waiting_pids=()
        waiting_rows=()
      fi
    done
  fi

  if (( ${#waiting_rows[@]} > 0 )); then
    REBUILD_REINDEXING_ROWS=("${waiting_rows[@]}")
  fi

  # Second heal on projects whose follow-up reindex finished, to get the true
  # count of rows still without vectors. Never queue it once deadline passed.
  (( ${#ready_pids[@]} > 0 )) || return 0
  if (( SECONDS >= deadline )); then
    REBUILD_UNCHECKED_ROWS+=("${ready_rows[@]}")
    return 0
  fi
  local -a h2_pids=() h2_rows=() h2_jobs=() h2_ended=()
  local -a done_pids=() done_rows=()
  local answer job status h2_waiting
  SWITCH_DIR="$dir"
  trap on_rebuild_signal INT TERM
  for idx in "${!ready_pids[@]}"; do
    wpid="${ready_pids[$idx]}"
    wrow="${ready_rows[$idx]}"
    answer="$(fold_sh "$dir" "$FOLD_SH_HEAL" "$wpid" 2>/dev/null || true)"
    job="$(grep -o '"job_id":"[^"]*"' <<< "$answer" | head -n 1 | cut -d'"' -f4 || true)"
    if [[ -n "$job" ]]; then
      h2_pids+=("$wpid")
      h2_rows+=("$wrow")
      h2_jobs+=("$job")
      h2_ended+=(0)
      HEAL_JOBS_OPEN+=("$job")
    else
      REBUILD_DEFERRED_ROWS+=("$wrow")
    fi
  done

  if (( ${#h2_jobs[@]} > 0 )); then
    while :; do
      h2_waiting=0
      for idx in "${!h2_jobs[@]}"; do
        (( h2_ended[idx] == 0 )) || continue
        job="${h2_jobs[$idx]}"
        status="$(fold_sh "$dir" "$FOLD_SH_JOB" "$job" 2>/dev/null | grep -o '"status":"[a-z_]*"' | head -n 1 | cut -d'"' -f4 || true)"
        case "$status" in
          completed) h2_ended[idx]=1 ;;
          failed|cancelled) h2_ended[idx]=2 ;;
          *) h2_waiting=$((h2_waiting + 1)) ;;
        esac
      done
      HEAL_JOBS_OPEN=()
      for idx in "${!h2_jobs[@]}"; do
        (( h2_ended[idx] == 0 )) && HEAL_JOBS_OPEN+=("${h2_jobs[$idx]}")
      done
      (( h2_waiting > 0 )) || break
      (( SECONDS < deadline )) || break
      rem=$((deadline - SECONDS))
      sleep_s="$REBUILD_POLL_S"
      if [[ "$sleep_s" =~ ^[0-9]+$ ]] && (( sleep_s > rem )); then
        sleep_s="$rem"
      fi
      sleep "$sleep_s"
    done
    if (( ${#HEAL_JOBS_OPEN[@]} > 0 )); then
      cancel_open_heals
    fi
    for idx in "${!h2_pids[@]}"; do
      if (( h2_ended[idx] == 1 )); then
        done_pids+=("${h2_pids[$idx]}")
        done_rows+=("${h2_rows[$idx]}")
      elif (( h2_ended[idx] == 0 )); then
        REBUILD_UNCHECKED_ROWS+=("${h2_rows[$idx]}")
      else
        REBUILD_DEFERRED_ROWS+=("${h2_rows[$idx]}")
      fi
    done
  fi
  trap 'exit 130' INT TERM

  (( ${#done_pids[@]} > 0 )) || return 0
  out="$(fold_sh "$dir" "$FOLD_SH_HEAL_STATUS" "$FOLD_AWK_HEAL_STATUS" "${done_pids[@]}" 2>/dev/null || true)"
  for idx in "${!done_pids[@]}"; do
    wpid="${done_pids[$idx]}"
    wrow="${done_rows[$idx]}"
    matched=0
    while IFS="$sep" read -r active deferred files_def pid pname; do
      [[ "$pid" == "$wpid" ]] || continue
      matched=1
      if [[ "$deferred" =~ ^[0-9]+$ ]] && (( deferred > 0 )); then
        REBUILD_DEFERRED_ROWS+=("${deferred}${sep}${files_def}${sep}${pid}${sep}${pname}")
      fi
      break
    done <<< "$out"
    if (( matched == 0 )); then
      REBUILD_DEFERRED_ROWS+=("$wrow")
    fi
  done
}

# Prints per-project guidance for rows Fold's heal deferred (never runs a
# forced reindex automatically, because it re-summarises every file via LLM).
# Projects still being re-indexed get a status note only (no force command).
print_deferred_heals() {
  (( ${#REBUILD_REINDEXING_ROWS[@]} > 0 || ${#REBUILD_UNCHECKED_ROWS[@]} > 0 || ${#REBUILD_DEFERRED_ROWS[@]} > 0 )) || return 0
  local sep=$'\x1f'
  local entry pid deferred files_def pname label row_word file_word verb pronoun files_ref cmd
  if (( ${#REBUILD_REINDEXING_ROWS[@]} > 0 )); then
    printf '\n'
    # shellcheck disable=SC2059
    printf "$MSG_REBUILD_REINDEX_STILL_RUNNING_FMT\n" "${#REBUILD_REINDEXING_ROWS[@]}"
    for entry in "${REBUILD_REINDEXING_ROWS[@]}"; do
      IFS="$sep" read -r deferred files_def pid pname <<< "$entry"
      label="$pid"
      if [[ -n "$pname" && "$pname" != "$pid" ]]; then
        label="${pname} (${pid})"
      fi
      row_word="rows"; verb="are"; (( deferred == 1 )) && { row_word="row"; verb="is"; }
      file_word="files"; (( files_def == 1 )) && file_word="file"
      # shellcheck disable=SC2059
      printf "$MSG_REBUILD_REINDEXING_FMT\n" \
        "$label" "$(with_commas "$deferred")" "$row_word" "$(with_commas "$files_def")" "$file_word" "$verb"
    done
  fi
  if (( ${#REBUILD_UNCHECKED_ROWS[@]} > 0 )); then
    printf '\n'
    # shellcheck disable=SC2059
    printf "$MSG_REBUILD_CHECK_TIMED_OUT_FMT\n" "${#REBUILD_UNCHECKED_ROWS[@]}"
    for entry in "${REBUILD_UNCHECKED_ROWS[@]}"; do
      IFS="$sep" read -r deferred files_def pid pname <<< "$entry"
      label="$pid"
      if [[ -n "$pname" && "$pname" != "$pid" ]]; then
        label="${pname} (${pid})"
      fi
      row_word="rows"; verb="are"; (( deferred == 1 )) && { row_word="row"; verb="is"; }
      file_word="files"; (( files_def == 1 )) && file_word="file"
      # shellcheck disable=SC2059
      printf "$MSG_REBUILD_UNCHECKED_FMT\n" \
        "$label" "$(with_commas "$deferred")" "$row_word" "$(with_commas "$files_def")" "$file_word" "$verb"
    done
  fi
  for entry in "${REBUILD_DEFERRED_ROWS[@]}"; do
    IFS="$sep" read -r deferred files_def pid pname <<< "$entry"
    label="$pid"
    if [[ -n "$pname" && "$pname" != "$pid" ]]; then
      label="${pname} (${pid})"
    fi
    row_word="rows"; (( deferred == 1 )) && row_word="row"
    file_word="files"; (( files_def == 1 )) && file_word="file"
    pronoun="them"; (( deferred == 1 )) && pronoun="it"
    files_ref="those files change"; (( files_def == 1 )) && files_ref="that file changes"
    # shellcheck disable=SC2016  # expanded by the container's shell when the user runs it
    cmd='docker compose exec -T fold sh -c '\''tok="${ADMIN_API_KEY:-}"; [ -n "$tok" ] || tok="${FOLD_TOKEN:-}"; [ -n "$tok" ] || tok="$(cat /run/fold-secret/token)"; printf "header = \"Authorization: Bearer %s\"\n" "$tok" | curl -fsS -g -K - -X POST -H "Content-Type: application/json" -d "{\"force\":true}" "http://127.0.0.1:3030/projects/$1/reindex"'\'' sh '"$(shell_quote_arg "$pid")"
    printf '\n'
    # shellcheck disable=SC2059
    printf "$MSG_REBUILD_DEFERRED_FMT\n" \
      "$label" "$(with_commas "$deferred")" "$row_word" "$(with_commas "$files_def")" "$file_word" "$pronoun" "$files_ref" "$pid" "$cmd"
  done
}

# Heals every project in $2 (one id per line) and waits for each job to end.
# Every job started is cancelled again if this stops before they all end.
rebuild_vectors() {
  local dir="$1" ids="$2" count id answer job status done_count=0 waiting=0
  REBUILD_DEFERRED_ROWS=()
  REBUILD_REINDEXING_ROWS=()
  REBUILD_UNCHECKED_ROWS=()
  count="$(grep -c . <<< "$ids" || true)"
  (( count > 0 )) || return 0
  SWITCH_DIR="$dir"
  trap on_rebuild_signal INT TERM
  # shellcheck disable=SC2059
  printf "$MSG_REBUILD_STEP_FMT\n" "$count"
  local -a jobs=()
  while IFS= read -r id; do
    [[ -n "$id" ]] || continue
    answer="$(fold_sh "$dir" "$FOLD_SH_HEAL" "$id" 2>/dev/null || true)"
    job="$(grep -o '"job_id":"[^"]*"' <<< "$answer" | head -n 1 | cut -d'"' -f4 || true)"
    # shellcheck disable=SC2059
    [[ -n "$job" ]] || die "$(printf "$MSG_REBUILD_START_FAILED_FMT" "$id")" 1
    jobs+=("$job")
    HEAL_JOBS_OPEN+=("$job")
  done <<< "$ids"
  local deadline=$((SECONDS + REBUILD_TIMEOUT_S)) idx failed=0
  local -a ended=()
  for idx in "${!jobs[@]}"; do ended[idx]=0; done
  while :; do
    waiting=0
    for idx in "${!jobs[@]}"; do
      (( ended[idx] == 0 )) || continue
      job="${jobs[$idx]}"
      status="$(fold_sh "$dir" "$FOLD_SH_JOB" "$job" 2>/dev/null | grep -o '"status":"[a-z_]*"' | head -n 1 | cut -d'"' -f4 || true)"
      case "$status" in
        completed) ended[idx]=1; done_count=$((done_count + 1)) ;;
        failed|cancelled) ended[idx]=2; failed=$((failed + 1)) ;;
        *) waiting=$((waiting + 1)) ;;
      esac
    done
    HEAL_JOBS_OPEN=()
    for idx in "${!jobs[@]}"; do
      (( ended[idx] == 0 )) && HEAL_JOBS_OPEN+=("${jobs[$idx]}")
    done
    # shellcheck disable=SC2059
    printf "$MSG_REBUILD_PROGRESS_FMT\n" "$done_count" "$count"
    (( waiting > 0 && failed == 0 )) || break
    (( SECONDS < deadline )) || break
    sleep "$REBUILD_POLL_S"
  done
  if (( done_count < count )); then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_REBUILD_INCOMPLETE_FMT" "$((count - done_count))" "$REBUILD_TIMEOUT_S")" 1
  fi
  trap 'exit 130' INT TERM
  read_heal_results "$dir" "$ids" "$deadline"
}

# "<id> <root path>" per project, all pages; stops on any answer that is not a project list.
read_project_pairs() {
  local dir="$1" pairs
  pairs="$(fold_sh "$dir" "$FOLD_SH_PROJECT_ROOTS" "$FOLD_AWK_PROJECTS" 2>/dev/null)" || die "$MSG_SWITCH_READ_FAILED" 1
  printf '%s' "$pairs"
}

# The estimate line, then the y/N question. Ctrl-C here changes nothing: no
# heal has started.
confirm_rebuild() {
  local dir="$1" pairs="$2" var="$3" question="$4" bytes low high version cap_note="none"
  printf '%s\n' "$MSG_REBUILD_ESTIMATING"
  bytes="$(estimate_rebuild_bytes "$dir" "$pairs")"
  read -r low high <<< "$(token_range_from_bytes "$bytes")"
  # shellcheck disable=SC2059
  printf "$MSG_REBUILD_ESTIMATE_FMT\n" "$(with_commas "$low")" "$(with_commas "$high")" "$(fold_embedding_name "$var")" "$var"
  print_rebuild_cost "$var" "$high"
  if (( OPT_VERBOSE == 1 )); then
    version="$(installed_fold_version "$dir")"
    fold_heal_is_capped "$version" && cap_note="$FOLD_HEAL_CAP_BYTES bytes a row"
    # shellcheck disable=SC2059
    printf "$MSG_REBUILD_ESTIMATE_DETAIL_FMT\n" "$bytes" "$cap_note" "${version:-unknown}" "$FOLD_KEYWORDS_ALLOWANCE_BYTES" "$FOLD_AGENT_META_ALLOWANCE_BYTES"
  fi
  confirm_or_stop "$question"
}

switch_embedding_provider() {
  local install_dir="$1" env_file="$1/.env" current_var current_name target_name pairs ids count
  fold_embedding_from_flags
  [[ -n "$FOLD_EMBED_VAR" ]] || die "$MSG_SWITCH_NEEDS_FLAG" 2
  current_var="$(current_fold_embedding_var "$env_file")"
  [[ -n "$current_var" ]] || die "$MSG_SWITCH_NO_CURRENT" 2
  current_name="$(fold_embedding_name "$current_var")"
  target_name="$(fold_embedding_name "$FOLD_EMBED_VAR")"
  if [[ "$current_var" == "$FOLD_EMBED_VAR" ]]; then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_SWITCH_SAME_FMT" "$current_name" "$current_name")" 2
  fi
  fold_answers "$install_dir" || die "$MSG_SWITCH_FOLD_DOWN" 1
  pairs="$(read_project_pairs "$install_dir")"
  ids="$(cut -d' ' -f1 <<< "$pairs")"
  count="$(grep -c . <<< "$ids" || true)"
  # shellcheck disable=SC2059
  confirm_rebuild "$install_dir" "$pairs" "$FOLD_EMBED_VAR" "$(printf "$MSG_SWITCH_CONFIRM_FMT" "$current_name" "$target_name" "$count")"

  # 1. The old provider row goes, so the new one is seeded from .env on start.
  printf '%s\n' "$MSG_SWITCH_STEP_REMOVE"
  local codes
  codes="$(fold_sh "$install_dir" "$FOLD_SH_REMOVE_PROVIDERS" 2>/dev/null)" || die "$MSG_SWITCH_REMOVE_FAILED" 1
  if grep -qv '^2[0-9][0-9]$' <<< "$codes" && [[ -n "$codes" ]]; then
    die "$MSG_SWITCH_REMOVE_FAILED" 1
  fi

  # 2. The vectors go; fold-data stays.
  printf '%s\n' "$MSG_SWITCH_STEP_WIPE"
  local project_name
  project_name="$(read_env_value "$env_file" "COMPOSE_PROJECT_NAME" || true)"
  [[ -n "$project_name" ]] || project_name="arc"
  (
    cd "$install_dir"
    run_compose stop fold qdrant >/dev/null
    run_compose rm -f qdrant >/dev/null
  )
  if docker volume inspect "${project_name}_qdrant-data" >/dev/null 2>&1; then
    docker volume rm "${project_name}_qdrant-data" >/dev/null
  fi

  # 3. The new provider in .env, the other two emptied (atomic, mode 600, old copy kept).
  local ts previous
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  previous="${install_dir}/.env.pre-switch.${ts}"
  TMP_ENV_NEW="${install_dir}/.env.switch.$$"
  (umask 077 && install -m 600 "$env_file" "$previous" && install -m 600 "$env_file" "$TMP_ENV_NEW")
  apply_fold_embedding "$TMP_ENV_NEW"
  # shellcheck disable=SC2059
  printf "$MSG_SWITCH_STEP_ENV_FMT\n" "$env_file" "$previous"
  mv -f "$TMP_ENV_NEW" "$env_file"
  TMP_ENV_NEW=""

  # 4. Start: Fold seeds the new provider into its empty provider table.
  printf '%s\n' "$MSG_SWITCH_STEP_START"
  (cd "$install_dir" && run_compose up -d >/dev/null) || die "$MSG_SWITCH_START_FAILED" 1
  wait_for_fold "$install_dir" || die "$MSG_SWITCH_START_FAILED" 1

  # 5. A heal per project rebuilds its vectors from the stored summaries.
  rebuild_vectors "$install_dir" "$ids"
  # shellcheck disable=SC2059
  printf "$MSG_SWITCH_DONE_FMT\n" "$target_name" "$count"
  print_deferred_heals
}

rebuild_embeddings() {
  local install_dir="$1" current_var pairs ids count
  current_var="$(current_fold_embedding_var "$install_dir/.env")"
  [[ -n "$current_var" ]] || die "$MSG_SWITCH_NO_CURRENT" 2
  fold_answers "$install_dir" || die "$MSG_SWITCH_FOLD_DOWN" 1
  pairs="$(read_project_pairs "$install_dir")"
  ids="$(cut -d' ' -f1 <<< "$pairs")"
  count="$(grep -c . <<< "$ids" || true)"
  # shellcheck disable=SC2059
  confirm_rebuild "$install_dir" "$pairs" "$current_var" "$(printf "$MSG_REBUILD_CONFIRM_FMT" "$count" "$(fold_embedding_name "$current_var")")"
  rebuild_vectors "$install_dir" "$ids"
  # shellcheck disable=SC2059
  printf "$MSG_REBUILD_DONE_FMT\n" "$count"
  print_deferred_heals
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
      --allow-remote-docker)
        OPT_ALLOW_REMOTE_DOCKER=1
        shift
        ;;
      --switch-embedding-provider)
        OPT_SWITCH_EMBEDDING=1
        shift
        ;;
      --rebuild-embeddings)
        OPT_REBUILD_EMBEDDINGS=1
        shift
        ;;
      --yes|-y)
        OPT_YES=1
        shift
        ;;
      --verbose)
        OPT_VERBOSE=1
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

  if (( OPT_SWITCH_EMBEDDING == 1 || OPT_REBUILD_EMBEDDINGS == 1 )); then
    [[ -z "$OPT_TARGET_VERSION" ]] || die "$MSG_SWITCH_NO_VERSION" 2
    if (( OPT_SWITCH_EMBEDDING == 1 && OPT_REBUILD_EMBEDDINGS == 1 )); then
      die "Error: pass --switch-embedding-provider or --rebuild-embeddings, not both." 2
    fi
    (( OPT_DRY_RUN == 0 )) || die "$MSG_SWITCH_NO_DRY_RUN" 2
    if (( OPT_REBUILD_EMBEDDINGS == 1 && OPT_FOLD_PROVIDER_FLAGS > 0 )); then
      die "$MSG_REBUILD_NO_PROVIDER_FLAG" 2
    fi
  elif [[ -z "$OPT_TARGET_VERSION" ]]; then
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
  check_remote_docker
  TMP_WORK_DIR="$(mktemp -d)"

  if (( OPT_SWITCH_EMBEDDING == 1 || OPT_REBUILD_EMBEDDINGS == 1 )); then
    # Ctrl-C or TERM stops at once (the EXIT trap still cleans up and cancels any
    # heal started); the shared trap would run cleanup and carry on.
    trap 'exit 130' INT TERM
    local switch_dir
    switch_dir="$(CDPATH='' cd -- "${OPT_DIR%/}" && pwd)"
    [[ -f "${switch_dir}/.env" ]] || die "Cannot find ${switch_dir}/.env. Pass --dir <install-dir>." 1
    warn_shell_compose_vars "${switch_dir}/.env"
    if (( OPT_SWITCH_EMBEDDING == 1 )); then
      switch_embedding_provider "$switch_dir"
    else
      rebuild_embeddings "$switch_dir"
    fi
    exit 0
  fi

  local target_ver
  target_ver="$(normalize_version "$OPT_TARGET_VERSION")"

  local install_dir
  install_dir="$(CDPATH='' cd -- "${OPT_DIR%/}" && pwd)"
  local env_file="${install_dir}/.env"
  [[ -f "$env_file" ]] || die "Cannot find ${env_file}. Run install.sh first or pass --dir <install-dir>." 1
  warn_shell_compose_vars "$env_file"

  local current_ver
  current_ver="$(read_env_value "$env_file" "ARC_VERSION" || true)"
  [[ -n "$current_ver" ]] || die "ARC_VERSION is not set in ${env_file}." 1
  current_ver="$(normalize_version "$current_ver")"

  # 1. Version comparison and downgrade guard.
  local cmp
  cmp="$(semver_cmp "$target_ver" "$current_ver")"

  if [[ "$cmp" == "0" && "$OPT_FORCE" != "1" ]]; then
    if stack_is_healthy_for_noop "$install_dir"; then
      # shellcheck disable=SC2059
      printf "$MSG_ALREADY_RUNNING_FMT\n" "$current_ver"
      exit 0
    fi
    if (( OPT_DRY_RUN == 1 )); then
      printf '[dry-run] Arc v%s is in .env but stack is not running cleanly; would remove Created containers, run docker compose up -d, and smoke-check.\n' "$current_ver"
      exit 0
    fi
    local recover_os="linux" recover_url recover_ok=1 recover_reason="the smoke check did not pass"
    [[ "$(uname -s 2>/dev/null || true)" == "Darwin" ]] && recover_os="macos"
    check_docker_floor "$recover_os"
    detect_running_voice_bot_profile "$install_dir" "$(read_env_value "$env_file" "COMPOSE_PROFILES" || true)"
    recover_url="$(read_env_value "$env_file" "PLAYER_ONE_PUBLIC_URL" || echo "http://localhost:8080")"
    # shellcheck disable=SC2059
    printf "$MSG_RECOVERING_STACK_FMT\n" "$current_ver"
    # Only said, never a stop: starting the containers may not need the room.
    check_state_disk_space "$install_dir" "$DEFAULT_BACKUP_HELPER_IMAGE" || true
    UPGRADE_DIR="$install_dir"
    UPGRADE_CURRENT_VER="$current_ver"
    UPGRADE_TARGET_VER="$target_ver"
    UPGRADE_PHASE="apply"
    remove_created_containers "$install_dir"
    if ! run_compose_in_own_pgrp "$install_dir" up -d; then
      recover_ok=0
      recover_reason="could not start the containers (docker compose up -d failed)"
    fi
    UPGRADE_PHASE="post-apply"
    if (( UPGRADE_SIGNAL_PENDING == 1 && recover_ok == 1 )); then
      # shellcheck disable=SC2059
      printf "\n$MSG_INTERRUPTED_AFTER_APPLY_FMT\n" "$target_ver" >&2
      exit 130
    fi
    if (( recover_ok == 1 && OPT_SKIP_SMOKE == 0 )); then
      if ! (
        cd "$install_dir"
        ./smoke-check.sh
      ); then
        recover_ok=0
        recover_reason="the smoke check did not pass"
      fi
    fi
    if (( recover_ok == 0 )); then
      # shellcheck disable=SC2059
      die "$(printf "$MSG_RECOVER_FAIL_FMT" "$target_ver" "$recover_reason" "$install_dir")" 1
    fi
    # shellcheck disable=SC2059
    printf "$MSG_RECOVER_SUCCESS_FMT\n" "$target_ver" "$recover_url"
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
    (( OPT_ALLOW_REMOTE_DOCKER == 1 )) && restore_args+=("--allow-remote-docker")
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
  detect_running_voice_bot_profile "$install_dir" "$profiles"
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

  UPGRADE_DIR="$install_dir"
  UPGRADE_CURRENT_VER="$current_ver"

  # 5. Pre-pull target images while the live stack stays running.
  local pull_compose_args=(-f "${stage_dir}/docker-compose.yml")
  if [[ -f "${install_dir}/docker-compose.override.yml" ]]; then
    pull_compose_args+=(-f "${install_dir}/docker-compose.override.yml")
  fi
  local pull_profiles="$UPGRADE_COMPOSE_PROFILES"
  (( UPGRADE_SKIP_VOICE_PULL == 0 )) || UPGRADE_COMPOSE_PROFILES=""
  if ! run_compose "${pull_compose_args[@]}" --env-file "$staged_env" pull; then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_PULL_FAILED_FMT" "$target_ver" "$current_ver")" 1
  fi
  UPGRADE_COMPOSE_PROFILES="$pull_profiles"

  # The images are down, so what is free now is what the new release starts with.
  if ! check_state_disk_space "$install_dir" "$helper_image"; then
    # shellcheck disable=SC2059
    die "$(printf "$MSG_STATE_DISK_STOP_FMT" "$current_ver")" 1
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
    # The backup may have gone to the same disk.
    if ! check_state_disk_space "$install_dir" "$helper_image"; then
      (
        cd "$install_dir"
        run_compose up -d >/dev/null 2>&1 || true
      )
      # shellcheck disable=SC2059
      die "$(printf "$MSG_STATE_DISK_STOP_FMT" "$current_ver")" 1
    fi
  fi

  # 7. Apply staged deploy files (never touching .env or docker-compose.override.yml) and updated pins.
  # Back up .env to .env.pre-upgrade.<ts> (0600) first, write .env.new.$$ under umask 077, and
  # mv -f atomically onto .env so a mid-write failure never truncates .env.
  local upgrade_ok=1
  local fail_reason="the new release files could not be applied"
  local apply_ts pre_upgrade_env=""
  apply_ts="$(date -u +%Y%m%dT%H%M%SZ)"
  local pre_upgrade_candidate="${install_dir}/.env.pre-upgrade.${apply_ts}"
  TMP_ENV_NEW="${install_dir}/.env.new.$$"
  # From here until the stack is started again, a signal is held until the end.
  # A terminal's Ctrl-C reaches every process in the foreground process group;
  # file steps run with INT/TERM ignored and docker compose runs in its own
  # process group (run_in_own_pgrp) because Go's signal.Notify overrides an
  # inherited SIG_IGN. This shell still catches the signal and stops once up.
  UPGRADE_PHASE="apply"

  if (
    trap '' INT TERM
    umask 077 &&
      install -m 600 "$env_file" "$pre_upgrade_candidate"
  ); then
    pre_upgrade_env="$pre_upgrade_candidate"
    UPGRADE_PRE_UPGRADE_ENV="$pre_upgrade_candidate"
  else
    rm -f "$pre_upgrade_candidate"
    upgrade_ok=0
  fi

  if (( upgrade_ok == 1 )); then
    if ! (
      trap '' INT TERM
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
    if ! (
      trap '' INT TERM
      for script in install.sh upgrade.sh restore.sh smoke-check.sh; do
        if [[ -f "${install_dir}/${script}" ]]; then
          chmod +x "${install_dir}/${script}" || exit 1
        fi
      done
    ); then
      upgrade_ok=0
    fi
  fi

  if (( upgrade_ok == 1 )); then
    if ! (
      trap '' INT TERM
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
    remove_created_containers "$install_dir"
    local -a up_args=(up -d)
    (( OPT_FORCE == 1 )) && up_args+=(--force-recreate)
    if ! run_compose_in_own_pgrp "$install_dir" "${up_args[@]}"; then
      upgrade_ok=0
      fail_reason="could not start the updated containers (docker compose up -d failed)"
    fi
  fi
  # The new version is in place: a stop from here on says so, not "nothing was replaced".
  if (( upgrade_ok == 1 )); then
    UPGRADE_PHASE="post-apply"
    UPGRADE_TARGET_VER="$target_ver"
    UPGRADE_STACK_STOPPED=0
    if (( UPGRADE_SIGNAL_PENDING == 1 )); then
      # shellcheck disable=SC2059
      printf "\n$MSG_INTERRUPTED_AFTER_APPLY_FMT\n" "$target_ver" "$pre_upgrade_env" >&2
      exit 130
    fi
  fi

  if (( upgrade_ok == 1 && OPT_SKIP_SMOKE == 0 )); then
    if ! (
      cd "$install_dir"
      ./smoke-check.sh
    ); then
      upgrade_ok=0
      fail_reason="the smoke check did not pass"
    fi
  fi

  if (( upgrade_ok == 0 )); then
    local fail_msg
    if [[ -n "$backup_dir" ]]; then
      # shellcheck disable=SC2059
      fail_msg="$(printf "$MSG_UPGRADE_FAIL_WITH_BACKUP_FMT" "$target_ver" "$fail_reason" "$install_dir" "$current_ver" "$install_dir" "$backup_dir")"
    else
      # shellcheck disable=SC2059
      fail_msg="$(printf "$MSG_UPGRADE_FAIL_NO_BACKUP_FMT" "$target_ver" "$fail_reason" "$current_ver" "$install_dir")"
    fi
    if [[ -n "$pre_upgrade_env" && -f "$pre_upgrade_env" ]]; then
      # shellcheck disable=SC2059
      fail_msg="${fail_msg}"$'\n\n'"$(printf "$MSG_UPGRADE_FAIL_ENV_BACKUP_FMT" "$pre_upgrade_env")"
    fi
    die "$fail_msg" 1
  fi

  if (( OPT_SKIP_SMOKE == 0 )); then
    if [[ -n "$pre_upgrade_env" && -f "$pre_upgrade_env" ]]; then
      rm -f "$pre_upgrade_env"
      UPGRADE_PRE_UPGRADE_ENV=""
    fi
  fi

  # shellcheck disable=SC2059
  printf "$MSG_UPGRADE_SUCCESS_FMT\n" "$current_ver" "$target_ver" "$public_url"
  if [[ -n "$backup_dir" ]]; then
    # shellcheck disable=SC2059
    printf "$MSG_UPGRADE_SUCCESS_BACKUP_LINE_FMT\n" "$backup_dir"
  fi
  if (( OPT_SKIP_SMOKE == 1 )) && [[ -n "$pre_upgrade_env" && -f "$pre_upgrade_env" ]]; then
    # shellcheck disable=SC2059
    printf "$MSG_UPGRADE_FAIL_ENV_BACKUP_FMT\n" "$pre_upgrade_env"
  fi
}

main "$@"
