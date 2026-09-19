#!/bin/sh

# Timestamped, prefixed logging so pod logs show what boot phase did what.
log()  { echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') [start] $*"; }
fail() { echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') [start] FATAL: $*" >&2; exit 1; }

log "Starting Easy..."

# ── No core dumps anywhere in this container ───────────────────────
# The image ships with the core limit unlimited and core_pattern "core", so a
# crash writes a `core` file into the crashing process's working directory. For
# the gateway's descendants that directory is a customer workspace: on
# 2026-09-19 a sweep of the Linode fleet found 28 dumps across 16 tenants
# holding 3.7 GB, most of them chromium and chrome-headless-shell from the
# managed browser, the rest curl, node and dotnet from sandboxed exec. They are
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
# earliest shell owns every descendant. systemd installs (mai, host.example.com) already
# get this from LimitCORE, which is why no bare-metal host has ever produced
# one; this is the container's equivalent.
if [ "${EASY_ALLOW_CORE_DUMPS:-0}" = "1" ]; then
    log "EASY_ALLOW_CORE_DUMPS=1: leaving the core limit alone (debugging)."
elif ulimit -c 0 2>/dev/null; then
    log "Core dumps disabled for this container (ulimit -c 0)."
else
    log "WARNING: could not set the core limit; a crash may leave a core file in a workspace."
fi

SSHD_SUPERVISOR_PID=""
BROKER_SUPERVISOR_PID=""
OPENCLAW_PID=""

# A stale marker from a previous process/container must never make /health report
# ready before the current runtime has finished its compilation warm-up.
rm -f /tmp/gateway-ready /tmp/gateway-ready.json

# ── Compatibility API transition ───────────────────────────────────
# Node owns the former sidecar HTTP surfaces. Canonical EASY_* values win;
# legacy Helm and Compose names remain accepted while deployments roll over.
export EASY_COMPAT_PUBLIC_PORT="${EASY_COMPAT_PUBLIC_PORT:-${Sidecar__PublicPort:-${SIDECAR_PUBLIC_PORT:-8080}}}"
export EASY_COMPAT_INTERNAL_PORT="${EASY_COMPAT_INTERNAL_PORT:-${Sidecar__InternalPort:-${SIDECAR_INTERNAL_PORT:-8081}}}"
export EASY_GATEWAY_INTERNAL_URL="${EASY_GATEWAY_INTERNAL_URL:-${Sidecar__GatewayInternalUrl:-${SIDECAR_GATEWAY_INTERNAL_URL:-http://127.0.0.1:${EASY_COMPAT_INTERNAL_PORT}}}}"

export EASY_SEED_USERNAME="${EASY_SEED_USERNAME:-${Sidecar__SeedUsername:-${SIDECAR_SEED_USERNAME:-}}}"
export EASY_SEED_PASSWORD="${EASY_SEED_PASSWORD:-${Sidecar__SeedPassword:-${SIDECAR_SEED_PASSWORD:-}}}" # secret-scan-ok: env mapping only
export EASY_GATEWAY_URL="${EASY_GATEWAY_URL:-${Sidecar__GatewayUrl:-${SIDECAR_GATEWAY_URL:-}}}"
export EASY_INTERNAL_SECRET="${EASY_INTERNAL_SECRET:-${Sidecar__InternalSecret:-${SIDECAR_INTERNAL_SECRET:-}}}" # secret-scan-ok: env mapping only
export EASY_ADMIN_API_URL="${EASY_ADMIN_API_URL:-${Sidecar__AdminApiUrl:-${SIDECAR_ADMIN_API_URL:-}}}"
export EASY_ADMIN_INSTANCE_TOKEN="${EASY_ADMIN_INSTANCE_TOKEN:-${Sidecar__InstanceToken:-${SIDECAR_INSTANCE_TOKEN:-${Sidecar__AdminInstanceToken:-${SIDECAR_ADMIN_INSTANCE_TOKEN:-}}}}}" # secret-scan-ok: env mapping only

# ── Easy naming transition ─────────────────────────────────────────
# The same idea one step further out: a chart or compose file may set either
# spelling of a tenant-facing name. Since the 1.2 flip (2026-09-02) the read
# sites -- the runtime, docker-setup.mjs, this script's own lines below -- ask
# for the EASY_* spelling, so the mapping runs in BOTH directions of neglect:
# an Easy value is exported under the legacy name for any surviving legacy
# reader, and a value present only under the legacy name is exported under the
# Easy one so the flipped read sites see it. The Easy name wins when both are
# set. Everything downstream then sees one answer, which is the whole point:
# the canon resolver reads the three PATH pairs itself, and a name mapped here
# differently from the way the canon reads it would be a split brain.
#
# The pair list is owned by runtime/src/canon/env-names.ts and this copy is
# pinned to it by runtime/src/canon/start-sh-env-mapping.test.ts; the
# behaviour is proven by ops/deploy/start-sh-env-mapping-harness.sh. An absent
# name stays absent, and an empty value is not a value: nothing here ever
# exports an empty string.
# >>> easy-env-mapping (extracted by start-sh-env-mapping-harness.sh)
map_easy_env() {
    _easy_name="$1"
    _legacy_name="$2"
    eval "_easy_value=\${$_easy_name-}"
    eval "_legacy_value=\${$_legacy_name-}"
    if [ -n "$_easy_value" ]; then
        eval "export $_legacy_name=\"\$_easy_value\""
    elif [ -n "$_legacy_value" ]; then
        eval "export $_easy_name=\"\$_legacy_value\""
    fi
}

map_easy_env EASY_STATE_DIR OPENCLAW_STATE_DIR
map_easy_env EASY_CONFIG_PATH OPENCLAW_CONFIG_PATH
map_easy_env EASY_HOME OPENCLAW_HOME
map_easy_env EASY_WORKSPACE_DIR OPENCLAW_WORKSPACE_DIR
map_easy_env EASY_GATEWAY_TOKEN OPENCLAW_GATEWAY_TOKEN # secret-scan-ok: env mapping only
map_easy_env EASY_PUBLIC_URL OPENCLAW_PUBLIC_URL
map_easy_env EASY_GATEWAY_PUBLIC_URL OPENCLAW_GATEWAY_PUBLIC_URL
map_easy_env EASY_EXTENSIONS OPENCLAW_EXTENSIONS
map_easy_env EASY_BUNDLED_PLUGINS_DIR OPENCLAW_BUNDLED_PLUGINS_DIR
map_easy_env EASY_UPDATE_GATE OPENCLAW_UPDATE_GATE
map_easy_env EASY_VAULT_KEY_FILE OPENCLAW_VAULT_KEY_FILE
map_easy_env EASY_VAULT_AUTO_INIT OPENCLAW_VAULT_AUTO_INIT
# The rows below are the TENANT-FACING outcome of the 2026-09-02
# env-classification ruling (planning/runtime-rename-and-cut/env-classification.md).
# Many are read by host-side scripts or at image build time rather than in this
# container, where mapping them is a harmless no-op; the row exists because the
# canon table and this block are pinned to carry the same set.
map_easy_env EASY_BETA OPENCLAW_BETA
map_easy_env EASY_DRY_RUN OPENCLAW_DRY_RUN
map_easy_env EASY_GIT_DIR OPENCLAW_GIT_DIR
map_easy_env EASY_GIT_UPDATE OPENCLAW_GIT_UPDATE
map_easy_env EASY_GUM_VERSION OPENCLAW_GUM_VERSION
map_easy_env EASY_INSTALL_METHOD OPENCLAW_INSTALL_METHOD
map_easy_env EASY_INSTALL_SH_NO_RUN OPENCLAW_INSTALL_SH_NO_RUN
map_easy_env EASY_NO_ONBOARD OPENCLAW_NO_ONBOARD
map_easy_env EASY_NO_PROMPT OPENCLAW_NO_PROMPT
map_easy_env EASY_NPM_LOGLEVEL OPENCLAW_NPM_LOGLEVEL
map_easy_env EASY_PROFILE OPENCLAW_PROFILE
map_easy_env EASY_TAGLINE_INDEX OPENCLAW_TAGLINE_INDEX
map_easy_env EASY_VERBOSE OPENCLAW_VERBOSE
map_easy_env EASY_VERIFY_INSTALL OPENCLAW_VERIFY_INSTALL
map_easy_env EASY_VERSION OPENCLAW_VERSION
map_easy_env EASY_ALLOW_INSECURE_PRIVATE_WS OPENCLAW_ALLOW_INSECURE_PRIVATE_WS
map_easy_env EASY_BRIDGE_PORT OPENCLAW_BRIDGE_PORT
map_easy_env EASY_CONFIG_DIR OPENCLAW_CONFIG_DIR
map_easy_env EASY_DOCKER_SOCKET OPENCLAW_DOCKER_SOCKET
map_easy_env EASY_EXTRA_MOUNTS OPENCLAW_EXTRA_MOUNTS
map_easy_env EASY_HOME_VOLUME OPENCLAW_HOME_VOLUME
map_easy_env EASY_IMAGE OPENCLAW_IMAGE
map_easy_env EASY_SANDBOX OPENCLAW_SANDBOX
map_easy_env EASY_TZ OPENCLAW_TZ
map_easy_env EASY_DOCKER_APT_PACKAGES OPENCLAW_DOCKER_APT_PACKAGES
map_easy_env EASY_DOCKER_APT_UPGRADE OPENCLAW_DOCKER_APT_UPGRADE
map_easy_env EASY_DOCKER_GPG_FINGERPRINT OPENCLAW_DOCKER_GPG_FINGERPRINT
map_easy_env EASY_INSTALL_BROWSER OPENCLAW_INSTALL_BROWSER
map_easy_env EASY_INSTALL_DOCKER_CLI OPENCLAW_INSTALL_DOCKER_CLI
map_easy_env EASY_NODE_BOOKWORM_DIGEST OPENCLAW_NODE_BOOKWORM_DIGEST
map_easy_env EASY_NODE_BOOKWORM_IMAGE OPENCLAW_NODE_BOOKWORM_IMAGE
map_easy_env EASY_NODE_BOOKWORM_SLIM_DIGEST OPENCLAW_NODE_BOOKWORM_SLIM_DIGEST
map_easy_env EASY_NODE_BOOKWORM_SLIM_IMAGE OPENCLAW_NODE_BOOKWORM_SLIM_IMAGE
map_easy_env EASY_VARIANT OPENCLAW_VARIANT
map_easy_env EASY_NAMESPACE OPENCLAW_NAMESPACE
map_easy_env EASY_NO_RESPAWN OPENCLAW_NO_RESPAWN
map_easy_env EASY_SUPERVISED OPENCLAW_SUPERVISED
map_easy_env EASY_CHAT_HISTORY_PERF OPENCLAW_CHAT_HISTORY_PERF
map_easy_env EASY_CONFIG_RECOVERY OPENCLAW_CONFIG_RECOVERY
map_easy_env EASY_DEBUG_INGRESS_TIMING OPENCLAW_DEBUG_INGRESS_TIMING
map_easy_env EASY_LAUNCHD_LABEL OPENCLAW_LAUNCHD_LABEL
map_easy_env EASY_LOG_LEVEL OPENCLAW_LOG_LEVEL
map_easy_env EASY_RESTART_AT OPENCLAW_RESTART_AT
map_easy_env EASY_SERVICE_KIND OPENCLAW_SERVICE_KIND
map_easy_env EASY_SERVICE_MARKER OPENCLAW_SERVICE_MARKER
map_easy_env EASY_SERVICE_VERSION OPENCLAW_SERVICE_VERSION
map_easy_env EASY_SYSTEMD_UNIT OPENCLAW_SYSTEMD_UNIT
map_easy_env EASY_VAULT_ALLOW_LOOPBACK_ORIGINS OPENCLAW_VAULT_ALLOW_LOOPBACK_ORIGINS
map_easy_env EASY_WINDOWS_TASK_NAME OPENCLAW_WINDOWS_TASK_NAME
map_easy_env EASY_LIVE_ANTHROPIC_KEY OPENCLAW_LIVE_ANTHROPIC_KEY # secret-scan-ok: env mapping only
map_easy_env EASY_LIVE_GEMINI_KEY OPENCLAW_LIVE_GEMINI_KEY # secret-scan-ok: env mapping only
map_easy_env EASY_LIVE_OPENAI_KEY OPENCLAW_LIVE_OPENAI_KEY # secret-scan-ok: env mapping only
map_easy_env EASY_LOAD_SHELL_ENV OPENCLAW_LOAD_SHELL_ENV
map_easy_env EASY_SHELL_ENV_TIMEOUT_MS OPENCLAW_SHELL_ENV_TIMEOUT_MS
map_easy_env EASY_TWITCH_ACCESS_TOKEN OPENCLAW_TWITCH_ACCESS_TOKEN # secret-scan-ok: env mapping only
map_easy_env EASY_CRON_JOB_ID OPENCLAW_CRON_JOB_ID
map_easy_env EASY_SKIP_CRON OPENCLAW_SKIP_CRON
map_easy_env EASY_TMUX_SOCKET_DIR OPENCLAW_TMUX_SOCKET_DIR
map_easy_env EASY_TURN_TIMING OPENCLAW_TURN_TIMING
# The vault environment key provider (2026-09-02 correction): operator-supplied,
# so it never had an in-tree setter for the by-surface census to find.
map_easy_env EASY_VAULT_KEY OPENCLAW_VAULT_KEY # secret-scan-ok: env mapping only
map_easy_env EASY_VAULT_KEY_ID OPENCLAW_VAULT_KEY_ID # secret-scan-ok: env mapping only
map_easy_env EASY_VAULT_ALLOW_ENV_KEY OPENCLAW_VAULT_ALLOW_ENV_KEY # secret-scan-ok: env mapping only
# The tenant's PUBLIC runtime origin (plan 1.3). NOT EASY_GATEWAY_URL, which
# is the former sidecar's INTERNAL URL and is set from a different chart value.
map_easy_env EASY_GATEWAY_LISTEN_URL OPENCLAW_GATEWAY_URL
# The R2 ruling of 2026-09-03 (lane r2-envs): every remaining legacy name the
# shipped runtime reads is a pair too, so an operator can spell any of them
# EASY_*. Most are read inside this container by the runtime process rather
# than by this script; the row exists because the canon table and this block
# are pinned to carry the same set. OPENCLAW_GATEWAY_URL is not here: its Easy
# name is EASY_GATEWAY_LISTEN_URL and step 1.3 owns that pair.
map_easy_env EASY_AGENT_DIR OPENCLAW_AGENT_DIR
map_easy_env EASY_AGENT_FILES OPENCLAW_AGENT_FILES
map_easy_env EASY_ALLOW_CRITICAL_PLUGIN_FAILURE OPENCLAW_ALLOW_CRITICAL_PLUGIN_FAILURE
map_easy_env EASY_ALLOW_MULTI_GATEWAY OPENCLAW_ALLOW_MULTI_GATEWAY
map_easy_env EASY_ALLOW_PROJECT_LOCAL_BIN OPENCLAW_ALLOW_PROJECT_LOCAL_BIN
map_easy_env EASY_ANTHROPIC_CACHE_DIAGNOSIS OPENCLAW_ANTHROPIC_CACHE_DIAGNOSIS
map_easy_env EASY_ANTHROPIC_PAYLOAD_LOG OPENCLAW_ANTHROPIC_PAYLOAD_LOG
map_easy_env EASY_ANTHROPIC_PAYLOAD_LOG_FILE OPENCLAW_ANTHROPIC_PAYLOAD_LOG_FILE
map_easy_env EASY_API_KEY OPENCLAW_API_KEY
map_easy_env EASY_APNS_KEY_ID OPENCLAW_APNS_KEY_ID
map_easy_env EASY_APNS_PRIVATE_KEY OPENCLAW_APNS_PRIVATE_KEY
map_easy_env EASY_APNS_PRIVATE_KEY_P8 OPENCLAW_APNS_PRIVATE_KEY_P8
map_easy_env EASY_APNS_PRIVATE_KEY_PATH OPENCLAW_APNS_PRIVATE_KEY_PATH
map_easy_env EASY_APNS_RELAY_ALLOW_HTTP OPENCLAW_APNS_RELAY_ALLOW_HTTP
map_easy_env EASY_APNS_RELAY_BASE_URL OPENCLAW_APNS_RELAY_BASE_URL
map_easy_env EASY_APNS_RELAY_TIMEOUT_MS OPENCLAW_APNS_RELAY_TIMEOUT_MS
map_easy_env EASY_APNS_TEAM_ID OPENCLAW_APNS_TEAM_ID
map_easy_env EASY_AUTH_SINGLE_STORE OPENCLAW_AUTH_SINGLE_STORE
map_easy_env EASY_AUTH_STORE_READONLY OPENCLAW_AUTH_STORE_READONLY
map_easy_env EASY_BASH_PENDING_MAX_OUTPUT_CHARS OPENCLAW_BASH_PENDING_MAX_OUTPUT_CHARS
map_easy_env EASY_BOOTSTRAP_SNAPSHOT_TTL_MS OPENCLAW_BOOTSTRAP_SNAPSHOT_TTL_MS
map_easy_env EASY_BROWSER_CDP_PORT OPENCLAW_BROWSER_CDP_PORT
map_easy_env EASY_BROWSER_CDP_SOURCE_RANGE OPENCLAW_BROWSER_CDP_SOURCE_RANGE
map_easy_env EASY_BROWSER_CONTROL_MODULE OPENCLAW_BROWSER_CONTROL_MODULE
map_easy_env EASY_BROWSER_ENABLE_NOVNC OPENCLAW_BROWSER_ENABLE_NOVNC
map_easy_env EASY_BROWSER_EXECUTABLE_PATH OPENCLAW_BROWSER_EXECUTABLE_PATH
map_easy_env EASY_BROWSER_HEADLESS OPENCLAW_BROWSER_HEADLESS
map_easy_env EASY_BROWSER_HOME OPENCLAW_BROWSER_HOME
map_easy_env EASY_BROWSER_NOVNC_PASSWORD OPENCLAW_BROWSER_NOVNC_PASSWORD
map_easy_env EASY_BROWSER_NOVNC_PORT OPENCLAW_BROWSER_NOVNC_PORT
map_easy_env EASY_BROWSER_NO_SANDBOX OPENCLAW_BROWSER_NO_SANDBOX
map_easy_env EASY_BROWSER_SCREEN_HEIGHT OPENCLAW_BROWSER_SCREEN_HEIGHT
map_easy_env EASY_BROWSER_SCREEN_WIDTH OPENCLAW_BROWSER_SCREEN_WIDTH
map_easy_env EASY_BROWSER_START_URL OPENCLAW_BROWSER_START_URL
map_easy_env EASY_BROWSER_VNC_PORT OPENCLAW_BROWSER_VNC_PORT
map_easy_env EASY_BUNDLED_HOOKS_DIR OPENCLAW_BUNDLED_HOOKS_DIR
map_easy_env EASY_BUNDLED_PLUGIN_ROOT OPENCLAW_BUNDLED_PLUGIN_ROOT
map_easy_env EASY_BUNDLED_SKILLS_DIR OPENCLAW_BUNDLED_SKILLS_DIR
map_easy_env EASY_BUNDLED_VERSION OPENCLAW_BUNDLED_VERSION
map_easy_env EASY_CACHE_TRACE OPENCLAW_CACHE_TRACE
map_easy_env EASY_CACHE_TRACE_FILE OPENCLAW_CACHE_TRACE_FILE
map_easy_env EASY_CACHE_TRACE_MESSAGES OPENCLAW_CACHE_TRACE_MESSAGES
map_easy_env EASY_CACHE_TRACE_PROMPT OPENCLAW_CACHE_TRACE_PROMPT
map_easy_env EASY_CACHE_TRACE_SYSTEM OPENCLAW_CACHE_TRACE_SYSTEM
map_easy_env EASY_CATALOG_RESET_DEBOUNCE_MS OPENCLAW_CATALOG_RESET_DEBOUNCE_MS
map_easy_env EASY_CHAT_TRACE OPENCLAW_CHAT_TRACE
map_easy_env EASY_CLAUDE_CLI_LOG_OUTPUT OPENCLAW_CLAUDE_CLI_LOG_OUTPUT
map_easy_env EASY_CLAWHUB_CONFIG_PATH OPENCLAW_CLAWHUB_CONFIG_PATH
map_easy_env EASY_CLAWHUB_TOKEN OPENCLAW_CLAWHUB_TOKEN
map_easy_env EASY_CLAWHUB_URL OPENCLAW_CLAWHUB_URL
map_easy_env EASY_CLI OPENCLAW_CLI
map_easy_env EASY_CLI_PATH OPENCLAW_CLI_PATH
map_easy_env EASY_CONFIG_CACHE_MS OPENCLAW_CONFIG_CACHE_MS
map_easy_env EASY_CONFIG_DOC_BASELINE_DEBUG OPENCLAW_CONFIG_DOC_BASELINE_DEBUG
map_easy_env EASY_DEBUG_HEALTH OPENCLAW_DEBUG_HEALTH
map_easy_env EASY_DEBUG_MEMORY_EMBEDDINGS OPENCLAW_DEBUG_MEMORY_EMBEDDINGS
map_easy_env EASY_DEFER_SHELL_ENV_FALLBACK OPENCLAW_DEFER_SHELL_ENV_FALLBACK
map_easy_env EASY_DEV_RATELIMIT_MODELS OPENCLAW_DEV_RATELIMIT_MODELS
map_easy_env EASY_DIAGNOSTICS OPENCLAW_DIAGNOSTICS
map_easy_env EASY_DISABLE_BONJOUR OPENCLAW_DISABLE_BONJOUR
map_easy_env EASY_DISABLE_BOOT_CONFIG_SANITIZE OPENCLAW_DISABLE_BOOT_CONFIG_SANITIZE
map_easy_env EASY_DISABLE_CONFIG_CACHE OPENCLAW_DISABLE_CONFIG_CACHE
map_easy_env EASY_DISABLE_LAZY_SUBCOMMANDS OPENCLAW_DISABLE_LAZY_SUBCOMMANDS
map_easy_env EASY_DISABLE_PLUGIN_DISCOVERY_CACHE OPENCLAW_DISABLE_PLUGIN_DISCOVERY_CACHE
map_easy_env EASY_DISABLE_PLUGIN_MANIFEST_CACHE OPENCLAW_DISABLE_PLUGIN_MANIFEST_CACHE
map_easy_env EASY_DISABLE_ROUTE_FIRST OPENCLAW_DISABLE_ROUTE_FIRST
map_easy_env EASY_DOMAIN_EVENT_CAP OPENCLAW_DOMAIN_EVENT_CAP
map_easy_env EASY_FALLBACK_CANDIDATE_TIMEOUT_MS OPENCLAW_FALLBACK_CANDIDATE_TIMEOUT_MS
map_easy_env EASY_GATEWAY_BIND OPENCLAW_GATEWAY_BIND
map_easy_env EASY_GATEWAY_PASSWORD OPENCLAW_GATEWAY_PASSWORD
map_easy_env EASY_GATEWAY_PORT OPENCLAW_GATEWAY_PORT
map_easy_env EASY_GATEWAY_WS_COMPRESSION OPENCLAW_GATEWAY_WS_COMPRESSION
map_easy_env EASY_GATEWAY_WS_COMPRESSION_THRESHOLD OPENCLAW_GATEWAY_WS_COMPRESSION_THRESHOLD
map_easy_env EASY_HANDSHAKE_TIMEOUT_MS OPENCLAW_HANDSHAKE_TIMEOUT_MS
map_easy_env EASY_HIDE_BANNER OPENCLAW_HIDE_BANNER
map_easy_env EASY_HIDE_PERSISTENCE_NOTE OPENCLAW_HIDE_PERSISTENCE_NOTE
map_easy_env EASY_HIDE_PROMPT_CATALOGUES OPENCLAW_HIDE_PROMPT_CATALOGUES
map_easy_env EASY_IMAGE_BACKEND OPENCLAW_IMAGE_BACKEND
map_easy_env EASY_LIVE_ANTHROPIC_KEYS OPENCLAW_LIVE_ANTHROPIC_KEYS
map_easy_env EASY_LIVE_TEST OPENCLAW_LIVE_TEST
map_easy_env EASY_LOG_PREFIX OPENCLAW_LOG_PREFIX
map_easy_env EASY_MDNS_HOSTNAME OPENCLAW_MDNS_HOSTNAME
map_easy_env EASY_MODEL OPENCLAW_MODEL
map_easy_env EASY_MPM_CATALOG_PATHS OPENCLAW_MPM_CATALOG_PATHS
map_easy_env EASY_NIX_MODE OPENCLAW_NIX_MODE
map_easy_env EASY_NODE_EXEC_FALLBACK OPENCLAW_NODE_EXEC_FALLBACK
map_easy_env EASY_NODE_EXEC_HOST OPENCLAW_NODE_EXEC_HOST
map_easy_env EASY_NODE_EXTRA_CA_CERTS_READY OPENCLAW_NODE_EXTRA_CA_CERTS_READY
map_easy_env EASY_NODE_OPTIONS_READY OPENCLAW_NODE_OPTIONS_READY
map_easy_env EASY_OAUTH_DIR OPENCLAW_OAUTH_DIR
map_easy_env EASY_PATH_BOOTSTRAPPED OPENCLAW_PATH_BOOTSTRAPPED
map_easy_env EASY_PINNED_WRITE_PYTHON OPENCLAW_PINNED_WRITE_PYTHON
map_easy_env EASY_PLUGIN_CATALOG_PATHS OPENCLAW_PLUGIN_CATALOG_PATHS
map_easy_env EASY_PLUGIN_DISCOVERY_CACHE_MS OPENCLAW_PLUGIN_DISCOVERY_CACHE_MS
map_easy_env EASY_PLUGIN_LOADER_DEBUG_STACKS OPENCLAW_PLUGIN_LOADER_DEBUG_STACKS
map_easy_env EASY_PLUGIN_MANIFEST_CACHE_MS OPENCLAW_PLUGIN_MANIFEST_CACHE_MS
map_easy_env EASY_PLUGIN_ROOT OPENCLAW_PLUGIN_ROOT
map_easy_env EASY_PREPEND_PATH OPENCLAW_PREPEND_PATH
map_easy_env EASY_PROVIDER_FIRST_CONTENT_TIMEOUT_MS OPENCLAW_PROVIDER_FIRST_CONTENT_TIMEOUT_MS
map_easy_env EASY_RAW_STREAM OPENCLAW_RAW_STREAM
map_easy_env EASY_RAW_STREAM_PATH OPENCLAW_RAW_STREAM_PATH
map_easy_env EASY_SESSION_CACHE_TTL_MS OPENCLAW_SESSION_CACHE_TTL_MS
map_easy_env EASY_SESSION_MANAGER_CACHE_TTL_MS OPENCLAW_SESSION_MANAGER_CACHE_TTL_MS
map_easy_env EASY_SHELL OPENCLAW_SHELL
map_easy_env EASY_SHOW_SECRETS OPENCLAW_SHOW_SECRETS
map_easy_env EASY_SKIP_BROWSER_CONTROL_SERVER OPENCLAW_SKIP_BROWSER_CONTROL_SERVER
map_easy_env EASY_SKIP_CANVAS_HOST OPENCLAW_SKIP_CANVAS_HOST
map_easy_env EASY_SKIP_CHANNELS OPENCLAW_SKIP_CHANNELS
map_easy_env EASY_SKIP_GMAIL_WATCHER OPENCLAW_SKIP_GMAIL_WATCHER
map_easy_env EASY_SKIP_PROVIDERS OPENCLAW_SKIP_PROVIDERS
map_easy_env EASY_SSH_PORT OPENCLAW_SSH_PORT
map_easy_env EASY_SUPPRESS_EXTENSION_API_WARNING OPENCLAW_SUPPRESS_EXTENSION_API_WARNING
map_easy_env EASY_SUPPRESS_NOTES OPENCLAW_SUPPRESS_NOTES
map_easy_env EASY_SUPPRESS_PLUGIN_SDK_COMPAT_WARNING OPENCLAW_SUPPRESS_PLUGIN_SDK_COMPAT_WARNING
map_easy_env EASY_SYNC_OPERATION_CAP OPENCLAW_SYNC_OPERATION_CAP
map_easy_env EASY_TAILNET_DNS OPENCLAW_TAILNET_DNS
map_easy_env EASY_TASK_SCRIPT OPENCLAW_TASK_SCRIPT
map_easy_env EASY_TASK_SCRIPT_NAME OPENCLAW_TASK_SCRIPT_NAME
map_easy_env EASY_TEST_CONFIG_OVERWRITE_LOG OPENCLAW_TEST_CONFIG_OVERWRITE_LOG
map_easy_env EASY_TEST_CONFIG_WRITE_ANOMALY_LOG OPENCLAW_TEST_CONFIG_WRITE_ANOMALY_LOG
map_easy_env EASY_TEST_CONSOLE OPENCLAW_TEST_CONSOLE
map_easy_env EASY_TEST_FAST OPENCLAW_TEST_FAST
map_easy_env EASY_TEST_FILE_LOG OPENCLAW_TEST_FILE_LOG
map_easy_env EASY_TEST_HANDSHAKE_TIMEOUT_MS OPENCLAW_TEST_HANDSHAKE_TIMEOUT_MS
map_easy_env EASY_TEST_MEMORY_UNSAFE_REINDEX OPENCLAW_TEST_MEMORY_UNSAFE_REINDEX
map_easy_env EASY_TEST_MINIMAL_GATEWAY OPENCLAW_TEST_MINIMAL_GATEWAY
map_easy_env EASY_TEST_ROUTING_DB OPENCLAW_TEST_ROUTING_DB
map_easy_env EASY_TEST_RUNTIME_LOG OPENCLAW_TEST_RUNTIME_LOG
map_easy_env EASY_TEST_TAILSCALE_BINARY OPENCLAW_TEST_TAILSCALE_BINARY
map_easy_env EASY_TEST_VAULT_BOOT_MIGRATION OPENCLAW_TEST_VAULT_BOOT_MIGRATION
map_easy_env EASY_THEME OPENCLAW_THEME
map_easy_env EASY_TOKEN OPENCLAW_TOKEN
map_easy_env EASY_TTS_PREFS OPENCLAW_TTS_PREFS
map_easy_env EASY_UPDATE_PACKAGE_SPEC OPENCLAW_UPDATE_PACKAGE_SPEC
map_easy_env EASY_URL OPENCLAW_URL
map_easy_env EASY_WATCH_COMMAND OPENCLAW_WATCH_COMMAND
map_easy_env EASY_WATCH_MODE OPENCLAW_WATCH_MODE
map_easy_env EASY_WATCH_SESSION OPENCLAW_WATCH_SESSION
map_easy_env EASY_WIDE_AREA_DOMAIN OPENCLAW_WIDE_AREA_DOMAIN
# <<< easy-env-mapping

# Classify the installation before this script creates any persistent state.
# Existing or uncertain volumes keep their legacy execution contract. A truly
# empty volume starts vault-native. The runtime treats this marker as immutable.
VAULT_STATE_DIR="${EASY_STATE_DIR:-${OPENCLAW_STATE_DIR:-/data/state}}"
VAULT_INSTALLATION_MARKER="$VAULT_STATE_DIR/vault-installation.json"
if [ ! -e "$VAULT_INSTALLATION_MARKER" ]; then
    requested_profile="${EASY_VAULT_INSTALLATION_PROFILE:-}"
    profile_source=operator-env
    case "$requested_profile" in
        legacy-compatible|vault-native) ;;
        *)
            requested_profile=legacy-compatible
            profile_source=managed-existing-state
            state_entry="$(find "$VAULT_STATE_DIR" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null || true)"
            home_entry="$(find /home/node/.openclaw -mindepth 1 \( -type f -o -type l \) -print -quit 2>/dev/null || true)"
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

# Keep the vault KEK outside EASY_STATE_DIR so normal state backups never
# contain both vault.db and its wrapping key. Platform operators can override
# this with a read-only mounted key ring or an external key provider. The
# mapping block above has already equalised the two spellings, so checking the
# Easy one is checking both; the defaults are exported under BOTH spellings
# for any surviving legacy reader.
if [ -z "${EASY_VAULT_KEY_FILE:-}" ]; then
    export EASY_VAULT_KEY_FILE=/home/node/.openclaw/vault-keys/keyring.json
    export OPENCLAW_VAULT_KEY_FILE="$EASY_VAULT_KEY_FILE"
    export EASY_VAULT_AUTO_INIT="${EASY_VAULT_AUTO_INIT:-1}"
    export OPENCLAW_VAULT_AUTO_INIT="$EASY_VAULT_AUTO_INIT"
    mkdir -p /home/node/.openclaw/vault-keys
    chown node:node /home/node/.openclaw/vault-keys
    chmod 700 /home/node/.openclaw/vault-keys
fi

# ── Root-only operations (volume mounts come in as root) ────────────
# chown stays non-fatal (pre-flight setup below fails the box if the
# consequence matters), but failures must be VISIBLE: a swallowed chown
# error on a fresh PVC is how tenant b4c5d6e8 booted with a root-owned
# workspace, lost its BOOTSTRAP.md seed, and silently skipped onboarding.
# The sweep stat-walks the ENTIRE persistent volume (both targets are on the
# same PVC -- ~119k files / ~18s of pod-start wall time on a large tenant)
# only to confirm ownership that is already correct after the first boot: the
# runtime only ever writes as `node`. Gate it behind a marker ON the volume so
# restarts skip the walk. A fresh or replaced PVC has no marker (it lives on the
# same disk), so it still gets the one-time fix. The marker is written ONLY after
# a clean sweep, so the b4c5d6e8 root-owned-workspace trap still retries on a
# partial failure instead of being masked. Bump the version suffix to force a
# one-time re-run across the fleet; delete the file to force it on one tenant.
#
# v2 (2026-07-04): the v1 blanket `chown -R node:node` predates sandbox agents.
# Sandbox and ordinary runtime principals (uid >= 20000, SANDBOX_UID_MIN in
# sandbox-agent.sh) legitimately own files they create in rw workspace shares.
# The dedicated easy-vault uid must also remain separate if a future mount places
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
mkdir -p /home/node/.openclaw/workspaces
chown node:node /home/node/.openclaw/workspaces

EASY_VAULT_UID="$(id -u easy-vault 2>/dev/null || true)"
RUNTIME_PRINCIPAL_STATE="${EASY_STATE_DIR:-${OPENCLAW_STATE_DIR:-/data/state}}/runtime-principals"
# "Wrong-owned" is ONE policy, defined once and shared by every reclaim below:
# not the gateway (uid 1000), not a sandbox or runtime principal (uid >= 20000,
# SANDBOX_UID_MIN in sandbox-agent.sh), and not the vault broker. Used unquoted so
# find sees separate arguments; every token is a literal or a numeric uid from
# `id -u`, so there is nothing that can word-split badly.
WRONG_OWNED_UIDS="! -uid 1000 ! -uid +19999"
if [ -n "$EASY_VAULT_UID" ]; then
    WRONG_OWNED_UIDS="$WRONG_OWNED_UIDS ! -uid $EASY_VAULT_UID"
fi

reclaim_gateway_files() {
    # Never dereference a symlink while repairing its owner. Its target may be
    # broker-owned or outside these roots even when the link itself is stale.
    find "$@" \
        \( -path "$RUNTIME_PRINCIPAL_STATE" -o -path "$RUNTIME_PRINCIPAL_STATE/*" \) -prune -o \
        $WRONG_OWNED_UIDS -exec chown -h node:node {} +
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
        /data|/data/*) reclaim_gateway_files /home/node/.openclaw /data ;;
        *) reclaim_gateway_files /home/node/.openclaw /data "$VAULT_STATE_DIR" ;;
    esac
}

# v4: home and state can be restored independently, so each persistent root owns
# its own marker. A marker in HOME alone must never hide a replaced state subPath.
HOME_OWNERSHIP_MARKER=/home/node/.openclaw/.easy-volume-ownership-v4
STATE_OWNERSHIP_MARKER="$VAULT_STATE_DIR/.easy-volume-ownership-v4"
ownership_markers_present() {
    [ -f "$HOME_OWNERSHIP_MARKER" ] && [ -f "$STATE_OWNERSHIP_MARKER" ]
}

if ownership_markers_present; then
    log "Volume ownership already normalised (home and state markers present); skipping ownership sweep."
else
    log "Reclaiming wrong-owned files (/home/node/.openclaw, /data and state; preserving broker and principal uids)..."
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
        rm -f /home/node/.openclaw/.easy-volume-ownership-v1 \
            /home/node/.openclaw/.easy-volume-ownership-v2 \
            /home/node/.openclaw/.easy-volume-ownership-v3
    else
        rm -f "$HOME_OWNERSHIP_MARKER" "$STATE_OWNERSHIP_MARKER"
        log "WARNING: ownership sweep reported errors (see above); markers NOT written, will retry next boot."
    fi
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
chmod 700 "$SERVICE_CREDENTIALS_DIR"

# Ordinary agents run their gateway commands as their own Linux user (runtime
# principals, uid 22000-29999), so a node-owned 0755 tool tree makes `npm i -g`,
# `pip install` or a binary dropped in bin/ fail with EACCES for EVERY agent -- the
# whole point of a persistent tool dir (#300). The easy-tools group (Dockerfile, gid
# 1900) is the narrow grant that fixes it.
#
# setgid alone is NOT enough: it makes new content inherit the GROUP, but the MODE
# still comes from the creator's umask (022 -> 0755), so the next agent could not
# write what the first installed. The DEFAULT ACL is what carries group-write down.
# Deliberately excludes gws and service-credentials: those hold credentials and stay
# node-only. Sandbox agents (uid 20000-20999) are NOT in this group -- they are the
# isolated ones by design, and a shared toolbox would defeat that.
if getent group easy-tools >/dev/null 2>&1; then
    for tools_dir in \
      "$TOOLS_ROOT" "$TOOLS_ROOT/bin" \
      "$TOOLS_ROOT/npm" "$TOOLS_ROOT/npm/lib" "$TOOLS_ROOT/npm/lib/node_modules" \
      "$TOOLS_ROOT/npm/bin" "$TOOLS_ROOT/npm-cache" "$TOOLS_ROOT/pip-cache" \
      "$TOOLS_ROOT/pip" "$TOOLS_ROOT/pipx" \
      "$TOOLS_ROOT/pnpm" "$TOOLS_ROOT/yarn" "$TOOLS_ROOT/cargo" \
      "$TOOLS_ROOT/rustup" "$TOOLS_ROOT/go" "$TOOLS_ROOT/uv" \
      "$TOOLS_ROOT/uv/tools" "$TOOLS_ROOT/uv/python" "$TOOLS_ROOT/uv/cache"; do
        chgrp easy-tools "$tools_dir" 2>/dev/null || true
        chmod 2775 "$tools_dir" 2>/dev/null || true
        setfacl -m g:easy-tools:rwx -d -m g:easy-tools:rwx "$tools_dir" 2>/dev/null || true
    done

    # Content installed before this landed predates the group, so it is node-owned
    # with no group write and no default ACL. One recursive pass fixes the existing
    # tree; the marker keeps it off every later boot, the same contract as the
    # volume-ownership markers above. Default ACLs apply to directories only, so the
    # file pass and the directory pass are separate.
    TOOLS_GROUP_MARKER="$TOOLS_ROOT/.easy-tools-group-v1"
    if [ ! -f "$TOOLS_GROUP_MARKER" ]; then
        log "Granting easy-tools group access to existing tool installs (one-time)..."
        if chgrp -R easy-tools "$TOOLS_ROOT" 2>/dev/null \
            && chmod -R g+w "$TOOLS_ROOT" 2>/dev/null \
            && setfacl -R -m g:easy-tools:rwx "$TOOLS_ROOT" 2>/dev/null \
            && find "$TOOLS_ROOT" -type d -exec setfacl -d -m g:easy-tools:rwx {} + 2>/dev/null; then
            if : > "$TOOLS_GROUP_MARKER" && chown node:node "$TOOLS_GROUP_MARKER"; then
                log "easy-tools group migration done (skipped next boot)."
            else
                rm -f "$TOOLS_GROUP_MARKER"
                log "WARNING: easy-tools marker write failed; will retry next boot."
            fi
        else
            log "WARNING: easy-tools group migration reported errors; will retry next boot."
        fi
    fi
else
    log "WARNING: easy-tools group missing; agents will not be able to install tools."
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
exec node /app/flowdown/runtime/cli/flowdown.mjs "$@"
EOF
chmod 755 "$TOOLS_ROOT/bin/flowdown"
chown node:node "$TOOLS_ROOT/bin/flowdown"
export FLOWDOWN_CLI_PATH="${FLOWDOWN_CLI_PATH:-/app/flowdown/runtime/cli/flowdown.mjs}"

# ── IP protection: runtime home must be mode 700 so agents (as their
#    own uid) cannot read openclaw.json, plugin source, session state.
#    Volume mounts can reset mode; reapply here.
chmod 700 /home/node

# ── Start the local SSH identity transport ─────────────────────────
# Both sandbox agents and ordinary runtime principals use this loopback-only
# boundary. runtime-principal validates new Match User drop-ins and reloads this
# daemon with SIGHUP. Keep the real sshd process under a separate restart loop;
# a transport failure degrades isolated command and credential operations but
# must not stop normal runtime traffic.
RUNTIME_PRINCIPAL_HELPER=/usr/local/bin/runtime-principal

verify_runtime_principal_packaging() {
    if [ ! -x "$RUNTIME_PRINCIPAL_HELPER" ]; then
        log "WARNING: $RUNTIME_PRINCIPAL_HELPER is missing or not executable; ordinary runtime isolation is unavailable."
        return 1
    fi
    for runtime_command in flock getent groupadd ssh ssh-keygen ssh-keyscan sshd setfacl sudo useradd usermod; do
        if ! command -v "$runtime_command" >/dev/null 2>&1; then
            log "WARNING: runtime-principal dependency is missing: $runtime_command; ordinary runtime isolation is unavailable."
            return 1
        fi
    done
}

supervise_local_ssh() (
    sshd_pid=""
    trap 'if [ -n "$sshd_pid" ]; then kill "$sshd_pid" 2>/dev/null; wait "$sshd_pid" 2>/dev/null; fi; exit 0' TERM INT

    while :; do
        if ! /usr/sbin/sshd -t; then
            log "WARNING: local SSH configuration is invalid; isolated command and credential operations remain unavailable; retrying in 5 seconds."
            sleep 5
            continue
        fi

        log "Starting local SSH identity transport on 127.0.0.1:22..."
        /usr/sbin/sshd -D -e &
        sshd_pid=$!
        wait "$sshd_pid"
        sshd_status=$?
        sshd_pid=""
        log "WARNING: local SSH transport exited with status $sshd_status; normal gateway traffic continues; retrying in 5 seconds."
        sleep 5
    done
)

verify_runtime_principal_packaging || true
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
        log "Local SSH identity transport is ready on 127.0.0.1:22."
    else
        log "WARNING: local SSH transport is not ready yet; isolated operations remain unavailable while its supervisor retries."
    fi
else
    log "WARNING: sshd is missing; isolated command and credential operations are unavailable."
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
# broker-owned files and runtime-principal files (uid >= 20000).
if ! ownership_markers_present; then
    reclaim_gateway_files /home/node/.openclaw "$VAULT_STATE_DIR" || true
fi

# ── Jiti cache: nothing to do here ─────────────────────────────────
# This used to symlink /tmp/jiti onto a cache the image build had primed.
# The image primes none now: every extension ships compiled and loads through
# Node's native loader, and the plugin loader names its own cache directory
# (/app/node_modules/.cache/jiti, created in the Dockerfile) for the one case
# left, a tenant-added TypeScript extension. The symlink pointed at an empty
# directory on every tenant and logged "(0 files)" on every boot.

# ── Start easy-vault under its dedicated identity ──────────────────
# Credential use is an optional local capability. The broker has its own
# restart loop and may fail without taking normal runtime traffic down. Never
# fall back to running it as root or node: an unavailable broker must make only
# credential-backed operations fail closed.
EASY_VAULT_RUNTIME_DIR=/run/easy-vault
EASY_VAULT_GATEWAY_UID=""

prepare_easy_vault() {
    if [ "$(id -u)" -ne 0 ]; then
        log "WARNING: easy-vault requires root bootstrap; credential operations are unavailable."
        return 1
    fi
    if ! command -v /usr/local/bin/easy-vault >/dev/null 2>&1; then
        log "WARNING: easy-vault binary is missing; credential operations are unavailable."
        return 1
    fi
    if ! command -v setpriv >/dev/null 2>&1; then
        log "WARNING: setpriv is missing; refusing to run easy-vault under another identity."
        return 1
    fi
    if ! id easy-vault >/dev/null 2>&1 || ! getent group easy-vault-control >/dev/null 2>&1; then
        log "WARNING: easy-vault identities are missing; refusing to run the broker."
        return 1
    fi
    if [ "$(id -u easy-vault)" = "$(id -u node)" ]; then
        log "WARNING: easy-vault and gateway identities collide; refusing to run the broker."
        return 1
    fi
    EASY_VAULT_GATEWAY_UID="$(id -u node)"
    if ! id -nG node | tr ' ' '\n' | grep -qx easy-vault-control; then
        log "WARNING: gateway user lacks easy-vault-control membership; refusing to run the broker."
        return 1
    fi
    if ! install -d -o easy-vault -g easy-vault -m 0755 "$EASY_VAULT_RUNTIME_DIR"; then
        log "WARNING: cannot prepare $EASY_VAULT_RUNTIME_DIR; credential operations are unavailable."
        return 1
    fi
}

clear_easy_vault_runtime() {
    find "$EASY_VAULT_RUNTIME_DIR" -mindepth 1 -maxdepth 1 \
        \( -type s -o -name '*.pid' \) -delete
}

secure_easy_vault_sockets() {
    chown easy-vault:easy-vault-control "$EASY_VAULT_RUNTIME_DIR/control.sock" \
        && chmod 0660 "$EASY_VAULT_RUNTIME_DIR/control.sock" \
        && chown easy-vault:easy-vault "$EASY_VAULT_RUNTIME_DIR/data.sock" \
        && chmod 0666 "$EASY_VAULT_RUNTIME_DIR/data.sock"
}

supervise_easy_vault() (
    broker_pid=""
    trap 'if [ -n "$broker_pid" ]; then kill "$broker_pid" 2>/dev/null; wait "$broker_pid" 2>/dev/null; fi; exit 0' TERM INT
    ulimit -c 0

    while :; do
        if ! clear_easy_vault_runtime; then
            log "WARNING: cannot clear stale easy-vault sockets; retrying in 5 seconds."
            sleep 5
            continue
        fi

        log "Starting easy-vault credential broker..."
        setpriv --reuid=easy-vault --regid=easy-vault --init-groups --no-new-privs \
            /usr/local/bin/easy-vault broker \
            --control-socket "$EASY_VAULT_RUNTIME_DIR/control.sock" \
            --data-socket "$EASY_VAULT_RUNTIME_DIR/data.sock" \
            --gateway-uid "$EASY_VAULT_GATEWAY_UID" &
        broker_pid=$!

        sockets_ready=0
        attempts=0
        while [ "$attempts" -lt 50 ] && kill -0 "$broker_pid" 2>/dev/null; do
            if [ -S "$EASY_VAULT_RUNTIME_DIR/control.sock" ] \
                && [ -S "$EASY_VAULT_RUNTIME_DIR/data.sock" ]; then
                if secure_easy_vault_sockets; then
                    sockets_ready=1
                    log "easy-vault sockets ready under $EASY_VAULT_RUNTIME_DIR."
                else
                    log "WARNING: easy-vault socket permissions are unsafe; credential operations remain unavailable."
                    kill "$broker_pid" 2>/dev/null || true
                fi
                break
            fi
            attempts=$((attempts + 1))
            sleep 0.1
        done
        if [ "$sockets_ready" -eq 0 ] && kill -0 "$broker_pid" 2>/dev/null; then
            log "WARNING: easy-vault started without ready sockets; credential operations remain unavailable; restarting the broker."
            kill "$broker_pid" 2>/dev/null || true
        fi

        wait "$broker_pid"
        broker_status=$?
        broker_pid=""
        log "WARNING: easy-vault exited with status $broker_status; normal gateway traffic continues; retrying in 5 seconds."
        sleep 5
    done
)

if prepare_easy_vault; then
    supervise_easy_vault &
    BROKER_SUPERVISOR_PID=$!
    log "easy-vault supervisor started (pid $BROKER_SUPERVISOR_PID)."
fi

# ── Start runtime ───────────────────────────────────────────────────
log "Starting Easy runtime..."
# EASY_NO_RESPAWN disables the "full process restart" (spawn child +
# exit parent) that the runtime uses by default on Linux.  With this flag,
# SIGUSR1 triggers an in-process restart: the server tears down and
# restarts within the same Node process.  This avoids Docker detecting
# the parent exit and restarting the entire container (~8s overhead).
# EASY_SUPERVISED tells the runtime run loop that this script (and the
# container runtime behind it) relaunches a dead gateway, so a restart that
# fails with the port still bound by the previous listener may exit for a
# clean relaunch instead of staying alive as a half-dead process (#416).
# Both are set under BOTH spellings: this script supervises whatever build
# is installed, and during a deploy interim that can be one from before the
# 1.2 flip, which reads only the legacy names.
export EASY_NO_RESPAWN=1
export OPENCLAW_NO_RESPAWN=1
export EASY_SUPERVISED=1
export OPENCLAW_SUPERVISED=1
# util-linux su forwards TERM to its direct child. Replace the intermediary
# shell so Kubernetes shutdown reaches the runtime's clean-shutdown handler.
su -s /bin/sh node -c "exec env EASY_NO_RESPAWN=1 OPENCLAW_NO_RESPAWN=1 EASY_SUPERVISED=1 OPENCLAW_SUPERVISED=1 node /app/easy.mjs gateway --bind lan --port 18789" &
OPENCLAW_PID=$!
log "Gateway started (pid $OPENCLAW_PID)."

stop_auxiliary_services() {
    if [ -n "$BROKER_SUPERVISOR_PID" ]; then
        kill "$BROKER_SUPERVISOR_PID" 2>/dev/null || true
    fi
    if [ -n "$SSHD_SUPERVISOR_PID" ]; then
        kill "$SSHD_SUPERVISOR_PID" 2>/dev/null || true
    fi
}

shutdown() {
    trap - TERM INT
    log "Shutting down"
    kill "$OPENCLAW_PID" 2>/dev/null || true
    stop_auxiliary_services
    wait "$OPENCLAW_PID" 2>/dev/null || true
    if [ -n "$BROKER_SUPERVISOR_PID" ]; then
        wait "$BROKER_SUPERVISOR_PID" 2>/dev/null || true
    fi
    if [ -n "$SSHD_SUPERVISOR_PID" ]; then
        wait "$SSHD_SUPERVISOR_PID" 2>/dev/null || true
    fi
    exit 0
}

trap shutdown TERM INT

while kill -0 $OPENCLAW_PID 2>/dev/null; do
    sleep 1
done

stop_auxiliary_services
log "Gateway process (pid $OPENCLAW_PID) exited unexpectedly"
exit 1
