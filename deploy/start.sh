#!/bin/sh

# Timestamped, prefixed logging so pod logs show what boot phase did what.
log()  { echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') [start] $*"; }
fail() { echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') [start] FATAL: $*" >&2; exit 1; }

log "Starting Player One..."

# ── No core dumps anywhere in this container ───────────────────────
# The image ships with the core limit unlimited and core_pattern "core", so a
# crash writes a `core` file into the crashing process's working directory. For
# the gateway's descendants that directory is a workspace: a sweep across
# hosted instances once found 28 dumps across 16 tenants holding 3.7 GB, most
# of them chromium and chrome-headless-shell from the managed browser, the rest
# curl, node and dotnet from sandboxed exec. They are
# written by the per-session sandbox uid at mode 0600, which the gateway (uid
# node) cannot read, so each one also trips a workspace-watcher EACCES at boot.
#
# Two reasons to refuse them, not just the disk: a dump of any process here is
# a verbatim copy of its memory, which is why the vault broker below already
# sets this for itself, and a file the gateway cannot read is a permanent hole
# in the workspace the customer cannot see the cause of.
#
# Set here, before anything is spawned, because a process cannot lower its
# children's limits after the fact -- rlimits are inherited at fork, so the
# earliest shell owns every descendant. systemd installs already
# get this from LimitCORE, which is why bare-metal hosts do not produce
# one; this is the container's equivalent.
# shellcheck disable=SC3045  # container /bin/sh (dash) supports ulimit -c; required to disable core dumps
if [ "${PLAYER_ONE_ALLOW_CORE_DUMPS:-0}" = "1" ]; then
    log "PLAYER_ONE_ALLOW_CORE_DUMPS=1: leaving the core limit alone (debugging)."
elif ulimit -c 0 2>/dev/null; then
    log "Core dumps disabled for this container (ulimit -c 0)."
else
    log "WARNING: could not set the core limit; a crash may leave a core file in a workspace."
fi

SSHD_SUPERVISOR_PID=""
BROKER_SUPERVISOR_PID=""
PLAYER_ONE_PID=""

# A stale marker from a previous process/container must never make /health report
# ready before the current runtime has finished its compilation warm-up.
rm -f /tmp/gateway-ready /tmp/gateway-ready.json

# ── Compatibility API transition ───────────────────────────────────
# Node owns the former sidecar HTTP surfaces. Canonical PLAYER_ONE_* values win;
# legacy Helm and Compose names remain accepted while deployments roll over.
export PLAYER_ONE_COMPAT_PUBLIC_PORT="${PLAYER_ONE_COMPAT_PUBLIC_PORT:-${Sidecar__PublicPort:-${SIDECAR_PUBLIC_PORT:-8080}}}"
export PLAYER_ONE_COMPAT_INTERNAL_PORT="${PLAYER_ONE_COMPAT_INTERNAL_PORT:-${Sidecar__InternalPort:-${SIDECAR_INTERNAL_PORT:-8081}}}"
export PLAYER_ONE_GATEWAY_INTERNAL_URL="${PLAYER_ONE_GATEWAY_INTERNAL_URL:-${Sidecar__GatewayInternalUrl:-${SIDECAR_GATEWAY_INTERNAL_URL:-http://127.0.0.1:${PLAYER_ONE_COMPAT_INTERNAL_PORT}}}}"

export PLAYER_ONE_SEED_USERNAME="${PLAYER_ONE_SEED_USERNAME:-${Sidecar__SeedUsername:-${SIDECAR_SEED_USERNAME:-}}}"
export PLAYER_ONE_SEED_PASSWORD="${PLAYER_ONE_SEED_PASSWORD:-${Sidecar__SeedPassword:-${SIDECAR_SEED_PASSWORD:-}}}" # secret-scan-ok: env mapping only
export PLAYER_ONE_GATEWAY_URL="${PLAYER_ONE_GATEWAY_URL:-${Sidecar__GatewayUrl:-${SIDECAR_GATEWAY_URL:-}}}"
export PLAYER_ONE_INTERNAL_SECRET="${PLAYER_ONE_INTERNAL_SECRET:-${Sidecar__InternalSecret:-${SIDECAR_INTERNAL_SECRET:-}}}" # secret-scan-ok: env mapping only
export PLAYER_ONE_ADMIN_API_URL="${PLAYER_ONE_ADMIN_API_URL:-${Sidecar__AdminApiUrl:-${SIDECAR_ADMIN_API_URL:-}}}"
export PLAYER_ONE_ADMIN_INSTANCE_TOKEN="${PLAYER_ONE_ADMIN_INSTANCE_TOKEN:-${Sidecar__InstanceToken:-${SIDECAR_INSTANCE_TOKEN:-${Sidecar__AdminInstanceToken:-${SIDECAR_ADMIN_INSTANCE_TOKEN:-}}}}}" # secret-scan-ok: env mapping only

# Self-hosted Compose loads .env via env_file (never host-shell interpolation).
# Apply Fold wiring defaults when omitted from .env, keep Fold embedding keys
# out of the gateway process, and fail closed if required settings are missing.
apply_compose_env_defaults() {
    [ "${PLAYER_ONE_DEPLOY:-}" = "compose" ] || return 0
    unset GOOGLE_API_KEY OPENROUTER_API_KEY OLLAMA_URL
    export FOLD_URL="${FOLD_URL:-http://fold:3030}"
    export FOLD_WORKSPACE_PREFIX="${FOLD_WORKSPACE_PREFIX:-/player-one/workspaces}"
    [ -n "${PLAYER_ONE_GATEWAY_TOKEN:-}" ] || fail "Set PLAYER_ONE_GATEWAY_TOKEN in .env"
    [ -n "${PLAYER_ONE_INTERNAL_SECRET:-}" ] || fail "Set PLAYER_ONE_INTERNAL_SECRET in .env"
    [ -n "${PLAYER_ONE_SEED_USERNAME:-}" ] || fail "Set PLAYER_ONE_SEED_USERNAME in .env"
    [ -n "${PLAYER_ONE_SEED_PASSWORD:-}" ] || fail "Set PLAYER_ONE_SEED_PASSWORD in .env"
    [ -n "${PLAYER_ONE_PUBLIC_URL:-}" ] || fail "Set PLAYER_ONE_PUBLIC_URL in .env"
}
apply_compose_env_defaults

VAULT_STATE_DIR="${PLAYER_ONE_STATE_DIR:-/data/state}"

# ── Refuse the data of an old Easy install ─────────────────────────
# Easy is this product's predecessor. Versions 4.0.6 to 4.0.81 converted its data
# at the first start; this one cannot, and would start as a new install on top
# of it. So stop here, before the first write to either volume: 4.0.81 has to
# find the data exactly as it was.
#
# These are the signs 4.0.81 itself converts on. A link under an old name is
# not one of them: a finished conversion can leave those.
OLD_EASY_DATA_MESSAGE="This data comes from an old Easy install, and this version of Arc can't open it. This start changed nothing. It has to be started once with Arc 4.0.81, which converts it, and then updated to this version. If you can't choose the version yourself, ask whoever runs your Arc to do this."

is_real_file() { [ -f "$1" ] && [ ! -L "$1" ]; }
is_real_dir() { [ -d "$1" ] && [ ! -L "$1" ]; }

holds_old_easy_data() {
    # The conversion's own marker decides first. One that stopped part way still
    # needs 4.0.81 to finish it; any other content means the data is converted.
    easy_marker="$VAULT_STATE_DIR/.converted-from-easy.json"
    if [ -e "$easy_marker" ] || [ -L "$easy_marker" ]; then
        grep -Eq '"status"[[:space:]]*:[[:space:]]*"in-progress"' "$easy_marker" 2>/dev/null
        return
    fi

    # The old database, not yet renamed.
    if is_real_file "$VAULT_STATE_DIR/easy.db" && [ -s "$VAULT_STATE_DIR/easy.db" ]; then
        if ! is_real_file "$VAULT_STATE_DIR/1p.db" || [ ! -s "$VAULT_STATE_DIR/1p.db" ]; then
            return 0
        fi
    fi

    # The other signs count only while there is no current config.
    if [ -e "$VAULT_STATE_DIR/1p.json" ] || [ -L "$VAULT_STATE_DIR/1p.json" ]; then
        return 1
    fi
    for easy_config in easy.json openclaw.json; do
        is_real_file "$VAULT_STATE_DIR/$easy_config" && return 0
    done
    for easy_workspace in /home/node/.1p/workspaces/* "$VAULT_STATE_DIR/workspace" "$VAULT_STATE_DIR"/workspace-*; do
        is_real_dir "$easy_workspace" && is_real_dir "$easy_workspace/.openclaw" && return 0
    done
    return 1
}
if holds_old_easy_data; then
    fail "$OLD_EASY_DATA_MESSAGE"
fi

# Classify the installation before this script creates any persistent state.
# Existing or uncertain volumes keep their legacy execution contract. A truly
# empty volume starts vault-native. The runtime treats this marker as immutable.
VAULT_INSTALLATION_MARKER="$VAULT_STATE_DIR/vault-installation.json"
if [ ! -e "$VAULT_INSTALLATION_MARKER" ]; then
    requested_profile="${PLAYER_ONE_VAULT_INSTALLATION_PROFILE:-}"
    profile_source=operator-env
    case "$requested_profile" in
        legacy-compatible|vault-native) ;;
        *)
            requested_profile=legacy-compatible
            profile_source=managed-existing-state
            state_entry="$(find "$VAULT_STATE_DIR" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null || true)"
            home_entry="$(find /home/node/.1p -mindepth 1 \( -type f -o -type l \) -print -quit 2>/dev/null || true)"
            if [ -z "$state_entry" ] && [ -z "$home_entry" ]; then
                requested_profile=vault-native
                profile_source=managed-first-boot
            fi
            ;;
    esac
    mkdir -p "$VAULT_STATE_DIR"
    umask 077
    marker_tmp="$(mktemp "$VAULT_STATE_DIR/.vault-installation.XXXXXX")" \
        || fail "cannot create vault installation marker"
    if ! printf '{\n  "version": 1,\n  "profile": "%s",\n  "source": "%s"\n}\n' \
        "$requested_profile" "$profile_source" > "$marker_tmp"; then
        rm -f "$marker_tmp"
        fail "cannot write vault installation marker"
    fi
    if ! chown node:node "$marker_tmp"; then
        rm -f "$marker_tmp"
        fail "cannot assign vault installation marker ownership"
    fi
    if ! mv "$marker_tmp" "$VAULT_INSTALLATION_MARKER"; then
        rm -f "$marker_tmp"
        fail "cannot persist vault installation marker"
    fi
    log "Vault installation profile initialised as $requested_profile ($profile_source)."
fi

# Keep the vault KEK outside PLAYER_ONE_STATE_DIR so normal state backups never
# contain both vault.db and its wrapping key. Platform operators can override
# this with a read-only mounted key ring or an external key provider.
if [ -z "${PLAYER_ONE_VAULT_KEY_FILE:-}" ]; then
    export PLAYER_ONE_VAULT_KEY_FILE=/home/node/.1p/vault-keys/keyring.json
    export PLAYER_ONE_VAULT_AUTO_INIT="${PLAYER_ONE_VAULT_AUTO_INIT:-1}"
    mkdir -p /home/node/.1p/vault-keys
    chown node:node /home/node/.1p/vault-keys
    chmod 700 /home/node/.1p/vault-keys
fi

# ── Root-only operations (volume mounts come in as root) ────────────
# chown stays non-fatal (pre-flight setup below fails the box if the
# consequence matters), but failures must be VISIBLE: a swallowed chown
# error on a fresh PVC can leave a container booting with a root-owned
# workspace, losing its BOOTSTRAP.md seed and silently skipping onboarding.
# The sweep stat-walks the ENTIRE persistent volume (both targets are on the
# same PVC -- ~119k files / ~18s of pod-start wall time on a large tenant)
# only to confirm ownership that is already correct after the first boot: the
# runtime only ever writes as `node`. Gate it behind a marker ON the volume so
# restarts skip the walk. A fresh or replaced PVC has no marker (it lives on the
# same disk), so it still gets the one-time fix. The marker is written ONLY after
# a clean sweep, so a root-owned workspace still retries on a
# partial failure instead of being masked. Bump the version suffix to force a
# one-time re-run across the fleet; delete the file to force it on one tenant.
#
# v2 (2026-07-04): the v1 blanket `chown -R node:node` predates sandbox agents.
# Sandbox users (uid >= 20000, SANDBOX_UID_MIN in sandbox-agent.sh)
# legitimately own files they create in rw workspace shares.
# The dedicated player-one-vault uid must also remain separate if a future mount places
# one of its files below these roots. Reclaim ONLY wrong-owned files: root and
# stray sub-20000 uids, the debris of root `kubectl exec` sessions and
# mis-configured rclone daemons that leaves tenant files the runtime cannot edit
# (EACCES). On a fresh PVC everything arrives root-owned, so this still
# normalises the whole volume on first boot.
#
# `workspaces` is also a Kubernetes subPath mount point. Kubelet can materialise
# the mount point as root-owned on any boot, and fsGroup does not repair subPath
# ownership. Reclaim only this directory every boot; the marker below proves a
# previous deep sweep succeeded, not that this mount point is writable now.
mkdir -p /home/node/.1p/workspaces
chown node:node /home/node/.1p/workspaces

PLAYER_ONE_VAULT_UID="$(id -u player-one-vault 2>/dev/null || true)"
# "Wrong-owned" is ONE policy, defined once and shared by every reclaim below:
# not the gateway (uid 1000), not a sandbox user (uid >= 20000, SANDBOX_UID_MIN
# in sandbox-agent.sh), and not the vault broker. Used unquoted so
# find sees separate arguments; every token is a literal or a numeric uid from
# `id -u`, so there is nothing that can word-split badly.
WRONG_OWNED_UIDS="! -uid 1000 ! -uid +19999"
if [ -n "$PLAYER_ONE_VAULT_UID" ]; then
    WRONG_OWNED_UIDS="$WRONG_OWNED_UIDS ! -uid $PLAYER_ONE_VAULT_UID"
fi

reclaim_gateway_files() {
    # Never dereference a symlink while repairing its owner. Its target may be
    # broker-owned or outside these roots even when the link itself is stale.
    # shellcheck disable=SC2086  # intentional word splitting of POSIX find predicate (literal tokens + numeric uid)
    find "$@" $WRONG_OWNED_UIDS -exec chown -h node:node {} +
}

# A root `npm i -g` creates the package directory AND everything inside it, so
# chowning the package root alone is not enough: npm replaces a package by removing
# its old tree first, and that needs write permission on the directories INSIDE it.
# Detect shallowly, repair deeply. Only package roots are scanned -- one level down,
# and two for `@scope` packages -- and any wrong-owned root is then handed to the
# full reclaim above, which keeps the sandbox and vault exclusions. On a healthy
# tenant nothing matches and this is a readdir of one directory per installed global
# (2ms measured on a live tenant); the deep walk is paid only for a broken package.
reclaim_npm_global_packages() {
    npm_root="$1"
    [ -d "$npm_root" ] || return 0
    for npm_scope in "$npm_root" "$npm_root"/@*; do
        [ -d "$npm_scope" ] || continue
        # shellcheck disable=SC2086  # intentional word splitting of POSIX find predicate (literal tokens + numeric uid)
        find "$npm_scope" -mindepth 1 -maxdepth 1 $WRONG_OWNED_UIDS -print
    done | while IFS= read -r npm_entry; do
        # `IFS= read` scopes the empty IFS to the read builtin alone. Do NOT set IFS
        # for the loop body: $WRONG_OWNED_UIDS has to keep splitting on spaces inside
        # reclaim_gateway_files, and an IFS of newline silently passes the whole
        # predicate to find as one argument, so every repair fails.
        reclaim_gateway_files "$npm_entry" || exit 1
    done
}

reclaim_all_persistent_gateway_files() {
    case "$VAULT_STATE_DIR" in
        /data|/data/*) reclaim_gateway_files /home/node/.1p /data ;;
        *) reclaim_gateway_files /home/node/.1p /data "$VAULT_STATE_DIR" ;;
    esac
}

# v4: home and state can be restored independently, so each persistent root owns
# its own marker. A marker in HOME alone must never hide a replaced state subPath.
HOME_OWNERSHIP_MARKER=/home/node/.1p/.player-one-volume-ownership-v4
STATE_OWNERSHIP_MARKER="$VAULT_STATE_DIR/.player-one-volume-ownership-v4"
ownership_markers_present() {
    [ -f "$HOME_OWNERSHIP_MARKER" ] && [ -f "$STATE_OWNERSHIP_MARKER" ]
}

if ownership_markers_present; then
    log "Volume ownership already normalised (home and state markers present); skipping ownership sweep."
else
    log "Reclaiming wrong-owned files (/home/node/.1p, /data and state; preserving broker and sandbox uids)..."
    if reclaim_all_persistent_gateway_files; then
        ownership_stamp="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
        if printf 'ownership normalised %s\n' "$ownership_stamp" > "$HOME_OWNERSHIP_MARKER" \
            && printf 'ownership normalised %s\n' "$ownership_stamp" > "$STATE_OWNERSHIP_MARKER" \
            && chown node:node "$HOME_OWNERSHIP_MARKER" "$STATE_OWNERSHIP_MARKER"; then
            log "Ownership sweep done; wrote home and state markers (skipped next boot)."
        else
            rm -f "$HOME_OWNERSHIP_MARKER" "$STATE_OWNERSHIP_MARKER"
            log "WARNING: ownership marker write failed; markers removed, will retry next boot."
        fi
        rm -f /home/node/.1p/.player-one-volume-ownership-v1 \
            /home/node/.1p/.player-one-volume-ownership-v2 \
            /home/node/.1p/.player-one-volume-ownership-v3
    else
        rm -f "$HOME_OWNERSHIP_MARKER" "$STATE_OWNERSHIP_MARKER"
        log "WARNING: ownership sweep reported errors (see above); markers NOT written, will retry next boot."
    fi
fi

if is_real_dir "$VAULT_STATE_DIR"; then
    for pairing_state_dir in devices nodes; do
        if is_real_dir "$VAULT_STATE_DIR/$pairing_state_dir" && ! reclaim_gateway_files "$VAULT_STATE_DIR/$pairing_state_dir" -xdev \( -type d -o -links 1 \); then
            log "WARNING: could not reclaim ownership under $VAULT_STATE_DIR/$pairing_state_dir."
        fi
    done
fi

# The V8 compile cache used to live on the state volume (the Dockerfile set
# NODE_COMPILE_CACHE there until d55a67a69). Reading it back cost about nine
# seconds of every boot, so the var is gone and this removes what it left, once.
# It runs HERE, as root, because the directory holds root-owned entries: anything
# that ran `node` as root while the var was set wrote them. The first attempt ran
# in docker-setup.mjs as node, hit EACCES on those entries and stamped its marker
# anyway, so it never retried. The rule below is the ownership block's: a marker
# is written only once the directory is confirmed gone, so a failed removal
# retries on the next boot instead of hiding for good.
COMPILE_CACHE_DIR="$VAULT_STATE_DIR/.node-compile-cache"
COMPILE_CACHE_MARKER="$VAULT_STATE_DIR/.compile-cache-cleanup-v2.done"
if [ ! -f "$COMPILE_CACHE_MARKER" ]; then
    if [ -L "$COMPILE_CACHE_DIR" ] || { [ -e "$COMPILE_CACHE_DIR" ] && [ ! -d "$COMPILE_CACHE_DIR" ]; }; then
        # Not a directory we created; leave it, and do not warn on every boot.
        compile_cache_outcome="left alone, not a plain directory"
        compile_cache_settled=1
    else
        if [ -d "$COMPILE_CACHE_DIR" ]; then
            rm -rf "$COMPILE_CACHE_DIR"
            compile_cache_outcome="removed"
        else
            compile_cache_outcome="nothing to remove"
        fi
        if [ -e "$COMPILE_CACHE_DIR" ]; then
            log "WARNING: could not remove $COMPILE_CACHE_DIR; marker NOT written, will retry next boot."
            compile_cache_settled=0
        else
            compile_cache_settled=1
        fi
    fi
    if [ "$compile_cache_settled" = 1 ]; then
        printf 'settled %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$COMPILE_CACHE_MARKER" \
            && chown node:node "$COMPILE_CACHE_MARKER"
        rm -f "$VAULT_STATE_DIR/.compile-cache-cleanup-v1.done"
        # One line per outcome, once, so a fleet roll can be verified from logs
        # alone. No size in it on purpose: measuring would walk the tree a second
        # time, and rm has already walked it once.
        log "Compile cache on the state volume: $compile_cache_outcome ($COMPILE_CACHE_DIR); marker written."
    fi
fi
# Persistent, user-controlled tool installs live below the resolved state dir, so
# anything the user or their agent installs (npm -g, pip, cargo, go, or a downloaded
# binary) survives restarts and image rolls. The old /data/tools was the overlay and
# was wiped on every roll. Created here at boot because the PVC mounts over
# /data/state at runtime (a build-time mkdir under it would be hidden).
# <state>/gws holds gws's persisted credentials (GOOGLE_WORKSPACE_CLI_CONFIG_DIR).
# Own the DIRECTORIES only, non-recursively. start.sh runs as root, so mkdir makes
# these dirs root-owned and they need fixing -- but the CONTENTS are installed by the
# user/agent as `node` and are already node-owned. A recursive `chown -R` here re-walks
# the ENTIRE tool tree every boot (npm/pip/cargo/uv caches grow without bound: ~4.3s and
# climbing on a tenant with large caches) only to confirm ownership -- the same #89
# volume-chown trap (68cbabf7) on a new path. Non-recursive chown of the fixed dir set is
# O(dirs), self-heals any dir a future image adds to the list, and never touches the
# caches. A marker gate is wrong here (unlike the static volume): the tool-set changes
# over image versions, so a gated skip would strand newly-added root-owned dirs. The
# first-boot safety net for any stray root-owned CONTENT is the gated recursive
# `chown -R <state>` after pre-flight below.
#
# The per-manager PREFIX SKELETONS are part of that fixed dir set, not just the
# manager roots. npm resolves NPM_CONFIG_PREFIX to `<prefix>/lib/node_modules` and
# `<prefix>/bin`, two levels below the dir this list used to stop at, so whichever
# process ran `npm i -g` first created them and owned them. NPM_CONFIG_PREFIX is a
# container-wide Dockerfile ENV, so a root actor gets there first easily -- a root
# `kubectl exec` install, or kubelet materialising a mount point -- and then every
# install as `node` dies on `EACCES: mkdir '<prefix>/lib/node_modules/@scope'`
# (#300, reported against @openai/codex). Creating the skeleton here means npm never
# has to create it, and the non-recursive chown reclaims it if it drifted. pnpm, pipx
# and yarn are named for the same reason: the Dockerfile points them at persistent
# prefixes too, and they carry the identical trap.
TOOLS_ROOT="$VAULT_STATE_DIR/tools"
GWS_STATE_DIR="$VAULT_STATE_DIR/gws"
SERVICE_CREDENTIALS_DIR="$VAULT_STATE_DIR/service-credentials"
mkdir -p \
  "$TOOLS_ROOT/bin" "$TOOLS_ROOT/npm/lib/node_modules" "$TOOLS_ROOT/npm/bin" \
  "$TOOLS_ROOT/npm-cache" "$TOOLS_ROOT/pip-cache" \
  "$TOOLS_ROOT/pip" "$TOOLS_ROOT/pipx" "$TOOLS_ROOT/pnpm" "$TOOLS_ROOT/yarn" \
  "$TOOLS_ROOT/cargo" "$TOOLS_ROOT/rustup" "$TOOLS_ROOT/go" \
  "$TOOLS_ROOT/uv/tools" "$TOOLS_ROOT/uv/python" "$TOOLS_ROOT/uv/cache" \
  "$GWS_STATE_DIR" "$SERVICE_CREDENTIALS_DIR"
chown node:node \
  "$TOOLS_ROOT" "$TOOLS_ROOT/uv" \
  "$TOOLS_ROOT/bin" "$TOOLS_ROOT/npm" "$TOOLS_ROOT/npm/lib" \
  "$TOOLS_ROOT/npm/lib/node_modules" "$TOOLS_ROOT/npm/bin" \
  "$TOOLS_ROOT/npm-cache" "$TOOLS_ROOT/pip-cache" \
  "$TOOLS_ROOT/pip" "$TOOLS_ROOT/pipx" "$TOOLS_ROOT/pnpm" "$TOOLS_ROOT/yarn" \
  "$TOOLS_ROOT/cargo" "$TOOLS_ROOT/rustup" "$TOOLS_ROOT/go" \
  "$TOOLS_ROOT/uv/tools" "$TOOLS_ROOT/uv/python" "$TOOLS_ROOT/uv/cache" \
  "$GWS_STATE_DIR" "$SERVICE_CREDENTIALS_DIR"
chmod 700 "$GWS_STATE_DIR" "$SERVICE_CREDENTIALS_DIR"

# Ordinary agents used to run their gateway commands as their own Linux user (the
# runtime principals, uid 22000-29999, retired in 0.3.206), and a node-owned 0755
# tool tree made `npm i -g`, `pip install` or a binary dropped in bin/ fail with
# EACCES for every agent (#300). The player-one-tools group (Dockerfile, gid 1900)
# was the narrow grant that fixed it; it stays as the tool tree's group, so any
# member, node included, keeps write access to what another installed.
#
# setgid alone is NOT enough: it makes new content inherit the GROUP, but the MODE
# still comes from the creator's umask (022 -> 0755), so the next agent could not
# write what the first installed. The DEFAULT ACL is what carries group-write down.
# Deliberately excludes gws and service-credentials: those hold credentials and stay
# node-only. Sandbox agents (uid 20000-20999) are NOT in this group -- they are the
# isolated ones by design, and a shared toolbox would defeat that.
if getent group player-one-tools >/dev/null 2>&1; then
    for tools_dir in \
      "$TOOLS_ROOT" "$TOOLS_ROOT/bin" \
      "$TOOLS_ROOT/npm" "$TOOLS_ROOT/npm/lib" "$TOOLS_ROOT/npm/lib/node_modules" \
      "$TOOLS_ROOT/npm/bin" "$TOOLS_ROOT/npm-cache" "$TOOLS_ROOT/pip-cache" \
      "$TOOLS_ROOT/pip" "$TOOLS_ROOT/pipx" \
      "$TOOLS_ROOT/pnpm" "$TOOLS_ROOT/yarn" "$TOOLS_ROOT/cargo" \
      "$TOOLS_ROOT/rustup" "$TOOLS_ROOT/go" "$TOOLS_ROOT/uv" \
      "$TOOLS_ROOT/uv/tools" "$TOOLS_ROOT/uv/python" "$TOOLS_ROOT/uv/cache"; do
        chgrp player-one-tools "$tools_dir" 2>/dev/null || true
        chmod 2775 "$tools_dir" 2>/dev/null || true
        setfacl -m g:player-one-tools:rwx -d -m g:player-one-tools:rwx "$tools_dir" 2>/dev/null || true
    done

    # Content installed before this landed predates the group, so it is node-owned
    # with no group write and no default ACL. One recursive pass fixes the existing
    # tree; the marker keeps it off every later boot, the same contract as the
    # volume-ownership markers above. Default ACLs apply to directories only, so the
    # file pass and the directory pass are separate.
    TOOLS_GROUP_MARKER="$TOOLS_ROOT/.player-one-tools-group-v1"
    if [ ! -f "$TOOLS_GROUP_MARKER" ]; then
        log "Granting player-one-tools group access to existing tool installs (one-time)..."
        if chgrp -R player-one-tools "$TOOLS_ROOT" 2>/dev/null \
            && chmod -R g+w "$TOOLS_ROOT" 2>/dev/null \
            && setfacl -R -m g:player-one-tools:rwx "$TOOLS_ROOT" 2>/dev/null \
            && find "$TOOLS_ROOT" -type d -exec setfacl -d -m g:player-one-tools:rwx {} + 2>/dev/null; then
            if : > "$TOOLS_GROUP_MARKER" && chown node:node "$TOOLS_GROUP_MARKER"; then
                log "player-one-tools group migration done (skipped next boot)."
            else
                rm -f "$TOOLS_GROUP_MARKER"
                log "WARNING: player-one-tools marker write failed; will retry next boot."
            fi
        else
            log "WARNING: player-one-tools group migration reported errors; will retry next boot."
        fi
    fi
else
    log "WARNING: player-one-tools group missing; agents will not be able to install tools."
fi

# The packages INSIDE node_modules are created by whoever ran the install, so a
# single root `npm i -g` leaves a root-owned package tree that the fixed list above
# cannot name and that blocks every later install into it. Repair those every boot;
# see reclaim_npm_global_packages for why this scans package roots only and never
# the unbounded _cacache, which keeps it off the #89 recursive-chown trap that the
# rest of this block exists to avoid.
if ! reclaim_npm_global_packages "$TOOLS_ROOT/npm/lib/node_modules"; then
    log "WARNING: could not reclaim ownership under $TOOLS_ROOT/npm/lib/node_modules; 'npm i -g' may fail with EACCES."
fi

# Make the Flowdown runtime CLI available to generated flow artifacts and
# provider processes in both documented forms:
# - FLOWDOWN_CLI_PATH points at the Node module
# - `flowdown` is available on PATH for non-JavaScript callers
cat > "$TOOLS_ROOT/bin/flowdown" <<'EOF'
#!/usr/bin/env sh
exec node /app/assets/flowdown/runtime/cli/flowdown.mjs "$@"
EOF
chmod 755 "$TOOLS_ROOT/bin/flowdown"
chown node:node "$TOOLS_ROOT/bin/flowdown"
export FLOWDOWN_CLI_PATH="${FLOWDOWN_CLI_PATH:-/app/assets/flowdown/runtime/cli/flowdown.mjs}"

# ── Runtime state permissions: runtime home and state directory stay mode 700
#    so unprivileged sandbox users cannot traverse state, config, or databases.
#    Volume mounts can reset mode; reapply here and again after pre-flight setup.
secure_state_dir_permissions() {
    state_dir="$1"
    [ -d "$state_dir" ] && [ ! -L "$state_dir" ] || return 0
    chmod 700 "$state_dir" 2>/dev/null || true
    for state_subdir in gws service-credentials credentials devices agents; do
        if [ -d "$state_dir/$state_subdir" ] && [ ! -L "$state_dir/$state_subdir" ]; then
            chmod 700 "$state_dir/$state_subdir" 2>/dev/null || true
        fi
    done
    for state_file in 1p.json .env sessions.db sessions.db-wal sessions.db-shm vault.db vault.db-wal vault.db-shm; do
        if [ -f "$state_dir/$state_file" ] && [ ! -L "$state_dir/$state_file" ]; then
            chmod 600 "$state_dir/$state_file" 2>/dev/null || true
        fi
    done
}

chmod 700 /home/node
secure_state_dir_permissions "$VAULT_STATE_DIR"

# ── Start the local SSH transport ──────────────────────────────────
# Sandboxed agents (oc-<id>, sandbox-agent.sh) are reached over this
# loopback-only daemon; sandbox-agent validates their Match User drop-ins and
# reloads it with SIGHUP. Keep the real sshd process under a separate restart
# loop; a transport failure degrades sandboxed agents but must not stop normal
# runtime traffic.
supervise_local_ssh() (
    sshd_pid=""
    trap 'if [ -n "$sshd_pid" ]; then kill "$sshd_pid" 2>/dev/null; wait "$sshd_pid" 2>/dev/null; fi; exit 0' TERM INT

    while :; do
        if ! /usr/sbin/sshd -t; then
            log "WARNING: local SSH configuration is invalid; sandboxed agents remain unavailable; retrying in 5 seconds."
            sleep 5
            continue
        fi

        log "Starting local SSH transport on 127.0.0.1:22..."
        /usr/sbin/sshd -D -e &
        sshd_pid=$!
        wait "$sshd_pid"
        sshd_status=$?
        sshd_pid=""
        log "WARNING: local SSH transport exited with status $sshd_status; normal gateway traffic continues; retrying in 5 seconds."
        sleep 5
    done
)

if command -v sshd >/dev/null 2>&1; then
    mkdir -p /run/sshd
    supervise_local_ssh &
    SSHD_SUPERVISOR_PID=$!
    log "Local SSH supervisor started (pid $SSHD_SUPERVISOR_PID)."
    ssh_attempts=0
    ssh_ready=0
    while [ "$ssh_attempts" -lt 10 ] && kill -0 "$SSHD_SUPERVISOR_PID" 2>/dev/null; do
        if ssh-keyscan -T 1 -t ed25519 127.0.0.1 >/dev/null 2>&1; then
            ssh_ready=1
            break
        fi
        ssh_attempts=$((ssh_attempts + 1))
        sleep 0.1
    done
    if [ "$ssh_ready" -eq 1 ]; then
        log "Local SSH transport is ready on 127.0.0.1:22."
    else
        log "WARNING: local SSH transport is not ready yet; sandboxed agents remain unavailable while its supervisor retries."
    fi
else
    log "WARNING: sshd is missing; sandboxed agents are unavailable."
fi

# ── Pre-flight setup (config, auth, templates -- runs as node) ──────
# Fail the container if setup fails. A partial seed (e.g. BOOTSTRAP.md
# missing after an EACCES) makes the onboarding gate read the tenant as
# already onboarded and silently skips the first-run chat -- far worse
# than a visible crash-loop that retries a clean boot.
log "Running pre-flight setup (docker-setup.mjs)..."
if ! su -s /bin/sh node -c "node /app/deploy/docker-setup.mjs"; then
    fail "pre-flight setup failed; refusing to start the gateway (will retry on container restart)"
fi
log "Pre-flight setup finished."

# Ensure files created by pre-flight setup are node-owned. docker-setup.mjs runs
# AS node (su above), so it cannot create root-owned files -- this is
# belt-and-braces. Gate it behind the same one-time marker as the boot-time
# sweep so it does not re-walk the whole volume (~11s) on every restart. On a
# fresh PVC the boot-time sweep writes the marker before this point, and
# pre-flight's node-owned files need no fix; if that sweep FAILED (no marker),
# this still runs as the backup. Same uid rules as above: never steal
# broker-owned files or sandbox users' files (uid >= 20000).
if ! ownership_markers_present; then
    reclaim_gateway_files /home/node/.1p "$VAULT_STATE_DIR" || true
fi
secure_state_dir_permissions "$VAULT_STATE_DIR"

# ── Jiti cache: nothing to do here ─────────────────────────────────
# This used to symlink /tmp/jiti onto a cache the image build had primed.
# The image primes none now: every extension ships compiled and loads through
# Node's native loader, and the plugin loader names its own cache directory
# (/app/node_modules/.cache/jiti, created in the Dockerfile) for the one case
# left, a tenant-added TypeScript extension. The symlink pointed at an empty
# directory on every tenant and logged "(0 files)" on every boot.

# ── Start player-one-vault under its dedicated identity ──────────────────
# Credential use is an optional local capability. The broker has its own
# restart loop and may fail without taking normal runtime traffic down. Never
# fall back to running it as root or node: an unavailable broker must make only
# credential-backed operations fail closed.
PLAYER_ONE_VAULT_RUNTIME_DIR=/run/player-one-vault
PLAYER_ONE_VAULT_GATEWAY_UID=""

prepare_player_one_vault() {
    if [ "$(id -u)" -ne 0 ]; then
        log "WARNING: player-one-vault requires root bootstrap; credential operations are unavailable."
        return 1
    fi
    if ! command -v /usr/local/bin/player-one-vault >/dev/null 2>&1; then
        log "WARNING: player-one-vault binary is missing; credential operations are unavailable."
        return 1
    fi
    if ! command -v setpriv >/dev/null 2>&1; then
        log "WARNING: setpriv is missing; refusing to run player-one-vault under another identity."
        return 1
    fi
    if ! id player-one-vault >/dev/null 2>&1 || ! getent group player-one-vault-control >/dev/null 2>&1; then
        log "WARNING: player-one-vault identities are missing; refusing to run the broker."
        return 1
    fi
    if [ "$(id -u player-one-vault)" = "$(id -u node)" ]; then
        log "WARNING: player-one-vault and gateway identities collide; refusing to run the broker."
        return 1
    fi
    PLAYER_ONE_VAULT_GATEWAY_UID="$(id -u node)"
    if ! id -nG node | tr ' ' '\n' | grep -qx player-one-vault-control; then
        log "WARNING: gateway user lacks player-one-vault-control membership; refusing to run the broker."
        return 1
    fi
    if ! install -d -o player-one-vault -g player-one-vault -m 0755 "$PLAYER_ONE_VAULT_RUNTIME_DIR"; then
        log "WARNING: cannot prepare $PLAYER_ONE_VAULT_RUNTIME_DIR; credential operations are unavailable."
        return 1
    fi
}

clear_player_one_vault_runtime() {
    find "$PLAYER_ONE_VAULT_RUNTIME_DIR" -mindepth 1 -maxdepth 1 \
        \( -type s -o -name '*.pid' \) -delete
}

secure_player_one_vault_sockets() {
    chown player-one-vault:player-one-vault-control "$PLAYER_ONE_VAULT_RUNTIME_DIR/control.sock" \
        && chmod 0660 "$PLAYER_ONE_VAULT_RUNTIME_DIR/control.sock" \
        && chown player-one-vault:player-one-vault "$PLAYER_ONE_VAULT_RUNTIME_DIR/data.sock" \
        && chmod 0666 "$PLAYER_ONE_VAULT_RUNTIME_DIR/data.sock"
}

supervise_player_one_vault() (
    broker_pid=""
    trap 'if [ -n "$broker_pid" ]; then kill "$broker_pid" 2>/dev/null; wait "$broker_pid" 2>/dev/null; fi; exit 0' TERM INT
    # shellcheck disable=SC3045  # container /bin/sh (dash) supports ulimit -c; disables core dumps for vault broker
    ulimit -c 0

    while :; do
        if ! clear_player_one_vault_runtime; then
            log "WARNING: cannot clear stale player-one-vault sockets; retrying in 5 seconds."
            sleep 5
            continue
        fi

        log "Starting player-one-vault credential broker..."
        setpriv --reuid=player-one-vault --regid=player-one-vault --init-groups --no-new-privs \
            /usr/local/bin/player-one-vault broker \
            --control-socket "$PLAYER_ONE_VAULT_RUNTIME_DIR/control.sock" \
            --data-socket "$PLAYER_ONE_VAULT_RUNTIME_DIR/data.sock" \
            --gateway-uid "$PLAYER_ONE_VAULT_GATEWAY_UID" &
        broker_pid=$!

        sockets_ready=0
        attempts=0
        while [ "$attempts" -lt 50 ] && kill -0 "$broker_pid" 2>/dev/null; do
            if [ -S "$PLAYER_ONE_VAULT_RUNTIME_DIR/control.sock" ] \
                && [ -S "$PLAYER_ONE_VAULT_RUNTIME_DIR/data.sock" ]; then
                if secure_player_one_vault_sockets; then
                    sockets_ready=1
                    log "player-one-vault sockets ready under $PLAYER_ONE_VAULT_RUNTIME_DIR."
                else
                    log "WARNING: player-one-vault socket permissions are unsafe; credential operations remain unavailable."
                    kill "$broker_pid" 2>/dev/null || true
                fi
                break
            fi
            attempts=$((attempts + 1))
            sleep 0.1
        done
        if [ "$sockets_ready" -eq 0 ] && kill -0 "$broker_pid" 2>/dev/null; then
            log "WARNING: player-one-vault started without ready sockets; credential operations remain unavailable; restarting the broker."
            kill "$broker_pid" 2>/dev/null || true
        fi

        wait "$broker_pid"
        broker_status=$?
        broker_pid=""
        log "WARNING: player-one-vault exited with status $broker_status; normal gateway traffic continues; retrying in 5 seconds."
        sleep 5
    done
)

if prepare_player_one_vault; then
    supervise_player_one_vault &
    BROKER_SUPERVISOR_PID=$!
    log "player-one-vault supervisor started (pid $BROKER_SUPERVISOR_PID)."
fi

# ── Bundled Fold's admin token ─────────────────────────────────────
# Fold is part of a self-hosted Arc. An install from before that has no
# FOLD_TOKEN in .env, and its installed upgrade.sh cannot add one, so the
# gateway makes one once on the fold-secret volume (root-owned, mode 600), and
# Fold's entrypoint reads the same file. A FOLD_TOKEN set in .env always wins.
# Nothing happens where the volume is not mounted (hosted installs).
ensure_fold_token() {
    fold_secret_dir="${PLAYER_ONE_FOLD_SECRET_DIR:-/run/fold-secret}"
    [ -z "${FOLD_TOKEN:-}" ] || return 0
    [ -d "$fold_secret_dir" ] || return 0
    if [ ! -s "$fold_secret_dir/token" ]; then
        fold_prefix="$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
        fold_secret="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
        if [ "${#fold_prefix}" -ne 8 ] || [ "${#fold_secret}" -ne 32 ]; then
            log "WARNING: could not make a Fold token; memory search stays off until FOLD_TOKEN is set in .env."
            return 0
        fi
        # A stale token.tmp would keep its own mode through the redirect: remove it first.
        if ! (umask 077 && rm -f "$fold_secret_dir/token.tmp" \
            && printf 'fold_%s_%s' "$fold_prefix" "$fold_secret" > "$fold_secret_dir/token.tmp" \
            && mv -f "$fold_secret_dir/token.tmp" "$fold_secret_dir/token"); then
            rm -f "$fold_secret_dir/token.tmp"
            log "WARNING: could not write the Fold token; memory search stays off until FOLD_TOKEN is set in .env."
            return 0
        fi
        log "Made a Fold token on the fold-secret volume."
    fi
    chmod 600 "$fold_secret_dir/token" 2>/dev/null || true
    FOLD_TOKEN="$(cat "$fold_secret_dir/token")"
    export FOLD_TOKEN
}
ensure_fold_token

# ── Start runtime ───────────────────────────────────────────────────
log "Starting Player One runtime..."
# PLAYER_ONE_NO_RESPAWN disables the "full process restart" (spawn child +
# exit parent) that the runtime uses by default on Linux.  With this flag,
# SIGUSR1 triggers an in-process restart: the server tears down and
# restarts within the same Node process.  This avoids Docker detecting
# the parent exit and restarting the entire container (~8s overhead).
# PLAYER_ONE_SUPERVISED tells the runtime run loop that this script (and the
# container runtime behind it) relaunches a dead gateway, so a restart that
# fails with the port still bound by the previous listener may exit for a
# clean relaunch instead of staying alive as a half-dead process (#416).
export PLAYER_ONE_NO_RESPAWN=1
export PLAYER_ONE_SUPERVISED=1
# util-linux su forwards TERM to its direct child. Replace the intermediary
# shell so Kubernetes shutdown reaches the runtime's clean-shutdown handler.
su -s /bin/sh node -c "exec env PLAYER_ONE_NO_RESPAWN=1 PLAYER_ONE_SUPERVISED=1 node /app/1p.mjs gateway --bind lan --port 18789" &
PLAYER_ONE_PID=$!
log "Gateway started (pid $PLAYER_ONE_PID)."

stop_auxiliary_services() {
    if [ -n "$BROKER_SUPERVISOR_PID" ]; then
        kill "$BROKER_SUPERVISOR_PID" 2>/dev/null || true
    fi
    if [ -n "$SSHD_SUPERVISOR_PID" ]; then
        kill "$SSHD_SUPERVISOR_PID" 2>/dev/null || true
    fi
}

# shellcheck disable=SC2317,SC2329  # invoked indirectly via trap shutdown TERM INT
shutdown() {
    trap - TERM INT
    log "Shutting down"
    kill "$PLAYER_ONE_PID" 2>/dev/null || true
    stop_auxiliary_services
    wait "$PLAYER_ONE_PID" 2>/dev/null || true
    if [ -n "$BROKER_SUPERVISOR_PID" ]; then
        wait "$BROKER_SUPERVISOR_PID" 2>/dev/null || true
    fi
    if [ -n "$SSHD_SUPERVISOR_PID" ]; then
        wait "$SSHD_SUPERVISOR_PID" 2>/dev/null || true
    fi
    exit 0
}

trap shutdown TERM INT

while kill -0 $PLAYER_ONE_PID 2>/dev/null; do
    sleep 1
done

stop_auxiliary_services
log "Gateway process (pid $PLAYER_ONE_PID) exited unexpectedly"
exit 1
