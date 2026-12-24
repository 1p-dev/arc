#!/usr/bin/env python3
"""Generate the Environment variables reference page.

Usage: generate-environment.py <worktree-root> [output-path]

The script collects variable names from four places and joins each name with
the file that reads it:

  1. the canon alias table (runtime/src/canon/env-names.ts), which owns which
     names come in an PLAYER_ONE_/OPENCLAW_ pair;
  2. every `env.NAME` / `env["NAME"]` read under runtime/src, excluding tests
     and test harnesses;
  3. the generated provider auth env-var map and the channel/plugin credential
     registry;
  4. the UI build variables, the two service configs, the Dockerfiles and the
     deployment compose file.

Meanings are hand-curated in CURATED below, from a comment or a default in the
code. A name with no curated meaning gets a blank cell rather than a guess.

Two filters are applied on the way out, per the documentation rules:

  - a variable whose name carries an AI provider that may not be named is
     dropped (DROP_NAME_RE), and so is a row whose only read site is a file
     whose path carries that name (DROP_PATH_RE);
  - no value is ever printed: only names, curated meanings and defaults that
     are literals in the source.

The script prints a summary of counts and drops to stderr.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
from collections import defaultdict

# --------------------------------------------------------------------------
# Filters

DROP_NAME_RE = re.compile(r"ANTHROPIC|CLAUDE", re.I)
DROP_PATH_RE = re.compile(r"anthropic|claude", re.I)

# --------------------------------------------------------------------------
# Curation: name -> (group, meaning, default)
# An empty meaning renders as a blank cell. "" default renders as a dash.

PATHS = "paths"
DEPLOY = "deploy"
LISTENER = "listener"
BEHAVIOUR = "behaviour"
DIAG = "diag"
DEV = "dev"
HOST = "host"
SERVICE = "service"

CURATED: dict[str, tuple[str, str, str]] = {
    # --- paths and roots ---
    "PLAYER_ONE_STATE_DIR": (PATHS, "State directory: the live config file, per-agent state, credentials, logs and the databases.", "the first historical state directory that exists, else `~/.1p`"),
    "PLAYER_ONE_CONFIG_PATH": (PATHS, "Live config file. Overrides the file the runtime loads and writes.", "`<stateDir>/1p.json`"),
    "PLAYER_ONE_HOME": (PATHS, "Effective home the config home hangs off.", "`HOME`"),
    "PLAYER_ONE_CONFIG_DIR": (PATHS, "Config directory pin used by the Docker self-host flow. When set, the name migration treats the layout as environment pinned and renames nothing.", ""),
    "PLAYER_ONE_WORKSPACE_DIR": (PATHS, "Agent workspaces root, honoured by the skills catalogue wiring.", "`<configHome>/workspaces`"),
    "WORKSPACE_BASE_PATH": (PATHS, "Workspace base the orchestration layer scans and the Fold path translation strips.", "the conventional workspaces root"),
    "FOLD_WORKSPACE_PREFIX": (PATHS, "Mount point under which the search service sees the same workspace tree. Paths crossing that boundary are translated through it.", "no translation"),
    "PLAYER_ONE_BUNDLED_PLUGINS_DIR": (PATHS, "Directory the bundled extensions are loaded from.", "the directory beside the installed runtime"),
    "OPENCLAW_BUNDLED_PLUGIN_ROOT": (PATHS, "Root the container bootstrap resolves bundled plugin paths against.", "`/app`"),
    "OPENCLAW_BUNDLED_SKILLS_DIR": (PATHS, "Override for the shipped skills directory.", "the directory beside the installed runtime"),
    "OPENCLAW_BUNDLED_HOOKS_DIR": (PATHS, "Override for the shipped hooks directory.", "the directory beside the installed runtime"),
    "OPENCLAW_PLUGIN_ROOT": (PATHS, "Override for the plugin root a plugin resolves sibling files against.", ""),
    "OPENCLAW_OAUTH_DIR": (PATHS, "OAuth credential directory. Split from the credentials directory so a managed deployment can mount them separately.", "`<stateDir>/credentials`"),
    "OPENCLAW_AGENT_DIR": (PATHS, "Per-agent directory override.", "`<stateDir>/agents/<id>`"),
    "PI_CODING_AGENT_DIR": (PATHS, "Older spelling of the per-agent directory override, read as a fallback.", ""),
    "OPENCLAW_NIX_MODE": (PATHS, "Treat the install as a Nix store install, whose program directory is read-only.", "off"),
    "PLAYER_ONE_TOOLS": (PATHS, "Tool tree the agent installs language toolchains into. The container image sets it and points every package manager at it.", "`<stateDir>/tools`"),
    "AGENCY_BUNDLED_TEMPLATES_DIR": (PATHS, "Override for the bundled agent template directory.", "the directory beside the installed runtime"),
    "OPENCLAW_CLI_PATH": (PATHS, "Path to the runtime's own CLI, used when it re-invokes itself.", "resolved from the install"),
    "OPENCLAW_TTS_PREFS": (PATHS, "Path to the spoken-reply preferences file.", "under the state directory"),
    "PLAYER_ONE_VAULT_KEY_FILE": (PATHS, "Vault keyring file.", "under the state directory"),

    # --- deployment, supervision and updates ---
    "PLAYER_ONE_SUPERVISED": (DEPLOY, "Declares that a supervisor owns the process lifecycle, so the runtime does not manage its own restarts. Implied inside Kubernetes.", "off"),
    "PLAYER_ONE_NO_RESPAWN": (DEPLOY, "Never re-exec the process. A unit that hands restarts to systemd sets this.", "off"),
    "PLAYER_ONE_SERVICE_KIND": (DEPLOY, "What kind of service this process is. `gateway` makes credential resolution prefer the config file over the environment.", "environment first"),
    "PLAYER_ONE_SERVICE_MARKER": (DEPLOY, "Marker the installer writes so the process can recognise the service definition that started it.", ""),
    "PLAYER_ONE_SERVICE_VERSION": (DEPLOY, "Version stamp the installer persists into the service definition, reported by the runtime.", "the package version"),
    "PLAYER_ONE_VERSION": (DEPLOY, "Requested version for the install script, and a version stamp the runtime reports.", ""),
    "OPENCLAW_BUNDLED_VERSION": (DEPLOY, "Version of the bundled extension set, reported beside the runtime version.", ""),
    "PLAYER_ONE_SYSTEMD_UNIT": (DEPLOY, "Name of the systemd unit to restart on update.", "derived from the install"),
    "PLAYER_ONE_LAUNCHD_LABEL": (DEPLOY, "launchd job label to restart on update.", "derived from the install"),
    "PLAYER_ONE_WINDOWS_TASK_NAME": (DEPLOY, "Scheduled Task name to restart on update.", "derived from the install"),
    "OPENCLAW_TASK_SCRIPT": (DEPLOY, "Path to the script a Windows Scheduled Task runs.", "written by the installer"),
    "OPENCLAW_TASK_SCRIPT_NAME": (DEPLOY, "File name of that script.", "`gateway.cmd`"),
    "OPENCLAW_LOG_PREFIX": (DEPLOY, "Prefix for the launchd log file names.", "`gateway`"),
    "PLAYER_ONE_UPDATE_GATE": (DEPLOY, "Update gate override. `off`, `skip`, `disabled`, `false` or `0` disables the gate; it takes effect on container recreation, not restart.", "the gate is on"),
    "OPENCLAW_UPDATE_PACKAGE_SPEC": (DEPLOY, "Package specifier the global self-update installs.", "the published package"),
    "PLAYER_ONE_RESTART_AT": (DEPLOY, "Timestamp a restart request stamps into `env.vars`, read back after the restart.", ""),
    "PLAYER_ONE_PROFILE": (DEPLOY, "Named install profile. Selects a profile-scoped state layout and appears in the service definition.", "`default`"),
    "PLAYER_ONE_GIT_DIR": (DEPLOY, "Checkout the update command pulls from when the install is a git working tree.", ""),
    "PLAYER_ONE_CONFIG_RECOVERY": (DEPLOY, "Config recovery mode used when the config file will not parse at boot.", ""),
    "OPENCLAW_ALLOW_MULTI_GATEWAY": (DEPLOY, "Allow a second runtime process to hold the same state directory. The lock exists because two writers corrupt state.", "off"),
    "PLAYER_ONE_SUPERVISED_MARKER": (DEPLOY, "", ""),
    "OPENCLAW_AUTH_STORE_READONLY": (DEPLOY, "Open the provider auth store read only, so a short-lived process cannot rewrite it.", "off"),
    "OPENCLAW_AUTH_SINGLE_STORE": (DEPLOY, "Keep every agent's provider auth in one store instead of per-agent stores.", "off"),
    "OPENCLAW_AGENT_FILES": (DEPLOY, "Switches agents back to living inside the config document instead of per-agent files. An emergency override.", "per-agent files"),

    # --- the listener and platform integration ---
    "PLAYER_ONE_GATEWAY_TOKEN": (LISTENER, "Shared token clients present to the runtime listener.", ""),
    "OPENCLAW_GATEWAY_PASSWORD": (LISTENER, "Password for the terminal client when the listener is in password mode.", ""),
    "OPENCLAW_GATEWAY_PORT": (LISTENER, "Listener port used when writing a service definition.", "the configured port"),
    "PLAYER_ONE_PUBLIC_URL": (LISTENER, "Public URL of the installation. Features that mint public URLs report unavailable without it.", ""),
    "PLAYER_ONE_GATEWAY_PUBLIC_URL": (LISTENER, "Public URL of the runtime listener, where it differs from the installation URL.", ""),
    "PLAYER_ONE_GATEWAY_URL": (LISTENER, "Listener URL the compatibility auth service hands to the browser. Set explicitly empty to make the UI use the same-origin `/ws` endpoint. When unset it is derived from the public URL names.", "`http://localhost:18789`"),
    "PLAYER_ONE_BRIDGE_PORT": (LISTENER, "Port of the internal bridge listener in the Docker self-host layout.", ""),
    "PLAYER_ONE_ALLOW_INSECURE_PRIVATE_WS": (LISTENER, "Permit an unencrypted WebSocket to a private address. Off unless set to `1`.", "off"),
    "PLAYER_ONE_COMPAT_INTERNAL_PORT": (LISTENER, "Port of the internal compatibility HTTP listener.", "`8081`"),
    "PLAYER_ONE_INTERNAL_SECRET": (LISTENER, "Shared secret the internal compatibility listener requires.", ""),
    "SIDECAR_INTERNAL_SECRET": (LISTENER, "Older spelling of the internal compatibility secret, read as a fallback.", ""),
    "PLAYER_ONE_ADMIN_API_URL": (LISTENER, "Control API a managed installation registers with. Unset on a self-hosted install.", ""),
    "PLAYER_ONE_ADMIN_INSTANCE_TOKEN": (LISTENER, "Token for that control API. Unset on a self-hosted install.", ""),
    "OPENCLAW_DISABLE_BONJOUR": (LISTENER, "Disable mDNS service advertisement on the local network.", "advertisement on"),
    "OPENCLAW_MDNS_HOSTNAME": (LISTENER, "Host name advertised over mDNS.", "`openclaw`"),
    "OPENCLAW_SSH_PORT": (LISTENER, "SSH port advertised alongside the runtime in discovery records.", ""),
    "OPENCLAW_TAILNET_DNS": (LISTENER, "Tailnet DNS name used for discovery.", "detected"),
    "OPENCLAW_WIDE_AREA_DOMAIN": (LISTENER, "Wide-area DNS domain for discovery records.", "from config"),
    "OPENCLAW_HANDSHAKE_TIMEOUT_MS": (LISTENER, "Connection handshake timeout in milliseconds.", "the built-in timeout"),
    "KUBERNETES_SERVICE_HOST": (LISTENER, "Set by Kubernetes. Its presence alone puts the runtime into supervised mode.", ""),

    # --- behaviour and limits ---
    "PLAYER_ONE_SKIP_CRON": (BEHAVIOUR, "Do not start the scheduler. Scheduled jobs and watchers stay registered and do not run.", "the scheduler runs"),
    "PLAYER_ONE_CRON_JOB_ID": (BEHAVIOUR, "Id of the scheduled job in the environment of the command it runs, so a job can disable itself.", ""),
    "OPENCLAW_SKIP_CHANNELS": (BEHAVIOUR, "Do not start messaging channels.", "channels start"),
    "OPENCLAW_SKIP_PROVIDERS": (BEHAVIOUR, "Do not start provider discovery.", "providers start"),
    "OPENCLAW_SKIP_GMAIL_WATCHER": (BEHAVIOUR, "Do not start the mail watcher.", "the watcher starts"),
    "OPENCLAW_SKIP_CANVAS_HOST": (BEHAVIOUR, "Do not start the hosted-page server.", "it starts"),
    "OPENCLAW_SKIP_BROWSER_CONTROL_SERVER": (BEHAVIOUR, "Do not start the browser control server.", "it starts"),
    "OPENCLAW_BROWSER_CONTROL_MODULE": (BEHAVIOUR, "Module the browser control server is loaded from.", "the bundled module"),
    "OPENCLAW_NODE_EXEC_HOST": (BEHAVIOUR, "Force node-host command execution onto the app node.", "the runtime decides"),
    "OPENCLAW_NODE_EXEC_FALLBACK": (BEHAVIOUR, "Set to `0` to refuse the local fallback when no node answers.", "fallback allowed"),
    "OPENCLAW_IMAGE_BACKEND": (BEHAVIOUR, "Image processing backend. `sips` selects the macOS system tool.", "the bundled backend"),
    "OPENCLAW_SHELL": (BEHAVIOUR, "Shell the agent's command tool runs commands with.", "the login shell"),
    "OPENCLAW_ALLOW_PROJECT_LOCAL_BIN": (BEHAVIOUR, "Allow a project-local binary directory onto the agent's PATH. Off because a repository could then ship an executable the agent runs.", "off"),
    "OPENCLAW_PATH_BOOTSTRAPPED": (BEHAVIOUR, "Marker that PATH bootstrapping has already run in this process tree.", ""),
    "PLAYER_ONE_LOAD_SHELL_ENV": (BEHAVIOUR, "Import missing provider keys from a login shell at boot.", "off"),
    "PLAYER_ONE_SHELL_ENV_TIMEOUT_MS": (BEHAVIOUR, "Timeout for that login-shell import.", "`15000`"),
    "OPENCLAW_DEFER_SHELL_ENV_FALLBACK": (BEHAVIOUR, "Defer the login-shell import until after boot.", "off"),
    "OPENCLAW_CONFIG_CACHE_MS": (BEHAVIOUR, "How long a parsed config document is cached in process. `0` disables the cache.", "the built-in window"),
    "OPENCLAW_DISABLE_CONFIG_CACHE": (BEHAVIOUR, "Disable the parsed-config cache outright.", "cache on"),
    "OPENCLAW_DISABLE_BOOT_CONFIG_SANITIZE": (BEHAVIOUR, "Refuse the degraded boot that drops the config paths which fail validation, and fail instead.", "sanitising boot allowed"),
    "OPENCLAW_SESSION_CACHE_TTL_MS": (BEHAVIOUR, "Session store cache lifetime in milliseconds.", "the built-in window"),
    "OPENCLAW_SESSION_MANAGER_CACHE_TTL_MS": (BEHAVIOUR, "Session manager cache lifetime in milliseconds.", "the built-in window"),
    "OPENCLAW_BOOTSTRAP_SNAPSHOT_TTL_MS": (BEHAVIOUR, "Lifetime of the cached agent bootstrap snapshot.", "the built-in window"),
    "OPENCLAW_PLUGIN_DISCOVERY_CACHE_MS": (BEHAVIOUR, "Plugin discovery cache lifetime. `0` disables it.", "the built-in window"),
    "OPENCLAW_DISABLE_PLUGIN_DISCOVERY_CACHE": (BEHAVIOUR, "Disable the plugin discovery cache.", "cache on"),
    "OPENCLAW_PLUGIN_MANIFEST_CACHE_MS": (BEHAVIOUR, "Plugin manifest cache lifetime. `0` disables it.", "the built-in window"),
    "OPENCLAW_DISABLE_PLUGIN_MANIFEST_CACHE": (BEHAVIOUR, "Disable the plugin manifest cache.", "cache on"),
    "OPENCLAW_ALLOW_CRITICAL_PLUGIN_FAILURE": (BEHAVIOUR, "Continue booting when a plugin marked critical fails to load.", "boot stops"),
    "OPENCLAW_CATALOG_RESET_DEBOUNCE_MS": (BEHAVIOUR, "Debounce before the model catalogue is rebuilt after a config change.", "`1000`"),
    "OPENCLAW_FALLBACK_CANDIDATE_TIMEOUT_MS": (BEHAVIOUR, "Time a fallback model candidate is given before the next is tried. Opt in.", "`0`, disabled"),
    "OPENCLAW_PROVIDER_FIRST_CONTENT_TIMEOUT_MS": (BEHAVIOUR, "Time a provider is given to produce its first content before the turn gives up on it.", "the built-in timeout"),
    "OPENCLAW_DEV_RATELIMIT_MODELS": (BEHAVIOUR, "Comma separated model ids forced to report a rate limit, for exercising fallback.", ""),
    "OPENCLAW_DOMAIN_EVENT_CAP": (BEHAVIOUR, "Row cap on the domain event store.", "the built-in cap"),
    "OPENCLAW_SYNC_OPERATION_CAP": (BEHAVIOUR, "Row cap on retained workspace sync operations.", "the built-in cap"),
    "LARGE_UPLOAD_THRESHOLD_BYTES": (BEHAVIOUR, "Size above which an upload is tracked as a large upload.", "the built-in threshold"),
    "WORKSPACE_SYNC_CONCURRENCY": (BEHAVIOUR, "Number of workspace sync jobs run at once.", "the built-in value"),
    "WORKSPACE_SYNC_TRANSFERS": (BEHAVIOUR, "Parallel transfers per sync job.", "the built-in value"),
    "WORKSPACE_SYNC_CHECKERS": (BEHAVIOUR, "Parallel checkers per sync job.", "the built-in value"),
    "WORKSPACE_SYNC_FAST_LIST": (BEHAVIOUR, "Set to `0` to disable recursive listing during sync.", "on"),
    "WORKSPACE_SYNC_LIST_CUTOFF": (BEHAVIOUR, "Object count above which the sync switches listing strategy.", "the built-in value"),
    "PI_BASH_JOB_TTL_MS": (BEHAVIOUR, "Lifetime of a finished background command before its record is dropped.", "the built-in window"),
    "PI_CACHE_RETENTION": (BEHAVIOUR, "Prompt cache retention hint. `long` asks for the longer window.", "`short`"),
    "OPENCLAW_HIDE_PERSISTENCE_NOTE": (BEHAVIOUR, "Remove the persistence note from the system prompt.", "the note is included"),
    "OPENCLAW_HIDE_PROMPT_CATALOGUES": (BEHAVIOUR, "Remove the tool and skill catalogues from the system prompt.", "catalogues included"),
    "OPENCLAW_HIDE_BANNER": (BEHAVIOUR, "Hide the CLI banner.", "shown"),
    "OPENCLAW_SUPPRESS_NOTES": (BEHAVIOUR, "Suppress the terminal notes the CLI prints.", "shown"),
    "OPENCLAW_SUPPRESS_EXTENSION_API_WARNING": (BEHAVIOUR, "Suppress the warning about the deprecated extension API.", "warned"),
    "OPENCLAW_SUPPRESS_PLUGIN_SDK_COMPAT_WARNING": (BEHAVIOUR, "Suppress the warning about a plugin importing the pre-rename SDK path.", "warned"),
    "OPENCLAW_DISABLE_LAZY_SUBCOMMANDS": (BEHAVIOUR, "Register every CLI subcommand at startup instead of on demand.", "lazy"),
    "OPENCLAW_DISABLE_ROUTE_FIRST": (BEHAVIOUR, "Disable the fast CLI route that skips full program construction.", "fast route on"),
    "OPENCLAW_THEME": (BEHAVIOUR, "Terminal interface theme.", "detected from the terminal"),
    "OPENCLAW_SHOW_SECRETS": (BEHAVIOUR, "Set to `0` to keep secret-shaped values out of the status scan output.", "shown redacted"),
    "OPENCLAW_PINNED_WRITE_PYTHON": (BEHAVIOUR, "Python interpreter used by the pinned-write helper.", "the system interpreter"),
    "PLAYER_ONE_SOFFICE_PATH": (BEHAVIOUR, "LibreOffice binary used to render document previews and Download as PDF.", "the first of the fixed system paths, never `soffice` on PATH"),
    "SHERPA_ONNX_MODEL_DIR": (BEHAVIOUR, "Directory holding the local speech model files.", ""),
    "WHISPER_CPP_MODEL": (BEHAVIOUR, "Local transcription model file.", ""),
    "MINIMAX_API_HOST": (BEHAVIOUR, "Regional API host for the `minimax` provider.", "the provider default"),
    "FIRECRAWL_BASE_URL": (BEHAVIOUR, "Base URL for a self-hosted `firecrawl` endpoint.", "the hosted service"),
    "CLAWHUB_URL": (BEHAVIOUR, "Skill hub endpoint.", "the public hub"),
    "OPENCLAW_CLAWHUB_URL": (BEHAVIOUR, "Skill hub endpoint, prefixed spelling.", "the public hub"),
    "CLAWHUB_CONFIG_PATH": (BEHAVIOUR, "Path to the skill hub CLI configuration.", ""),
    "CLAWDHUB_CONFIG_PATH": (BEHAVIOUR, "Misspelled skill hub configuration path kept for older CLI builds.", ""),
    "OPENCLAW_CLAWHUB_CONFIG_PATH": (BEHAVIOUR, "Skill hub configuration path, prefixed spelling.", ""),
    "AWS_REGION": (BEHAVIOUR, "Region used when discovering models on the `amazon-bedrock` provider.", "`us-east-1`"),
    "AWS_DEFAULT_REGION": (BEHAVIOUR, "Fallback region for the same discovery.", "`us-east-1`"),
    "GCLOUD_PROJECT": (BEHAVIOUR, "Google Cloud project for cloud-hosted model access.", ""),
    "GOOGLE_CLOUD_PROJECT": (BEHAVIOUR, "Google Cloud project for cloud-hosted model access.", ""),
    "GOOGLE_CLOUD_LOCATION": (BEHAVIOUR, "Google Cloud location for cloud-hosted model access.", ""),
    "GOOGLE_APPLICATION_CREDENTIALS": (BEHAVIOUR, "Service account credentials file for cloud-hosted model access.", ""),
    "HELP_URL": (BEHAVIOUR, "Documentation URL the in-app help points at.", "the built-in URL"),
    "GIT_COMMIT": (BEHAVIOUR, "Build commit reported by the runtime.", "stamped at build"),
    "GIT_SHA": (BEHAVIOUR, "Alternative spelling of the build commit.", "stamped at build"),
    "PLAYER_ONE_TZ": (BEHAVIOUR, "Container timezone in the Docker self-host layout.", "the image default"),
    "PLAYER_ONE_SANDBOX": (BEHAVIOUR, "Sandbox mode for the Docker self-host layout.", ""),
    "PLAYER_ONE_DOCKER_SOCKET": (BEHAVIOUR, "Docker socket path mounted into the container.", ""),
    "PLAYER_ONE_EXTRA_MOUNTS": (BEHAVIOUR, "Extra bind mounts for the Docker self-host layout.", ""),
    "PLAYER_ONE_HOME_VOLUME": (BEHAVIOUR, "Named volume backing the container home directory.", ""),
    "PLAYER_ONE_IMAGE": (BEHAVIOUR, "Image the Docker self-host scripts run.", ""),
    "PLAYER_ONE_NAMESPACE": (BEHAVIOUR, "Namespace the example Kubernetes manifests deploy into.", "`openclaw`"),
    "PLAYER_ONE_EXTENSIONS": (BEHAVIOUR, "Extensions baked into the image at build time.", "the bundled set"),
    "PLAYER_ONE_DEPLOY": (DEPLOY, "Set to `compose` by the self-hosted Compose bundle; `fold.status` reports it as `selfHosted` so the UI can show install-folder hints.", ""),
    "PLAYER_ONE_VAULT_AUTO_INIT": (BEHAVIOUR, "Set to `0` to stop the vault initialising its keyring on first boot.", "auto init on"),
    "PLAYER_ONE_VAULT_ALLOW_LOOPBACK_ORIGINS": (BEHAVIOUR, "Allow loopback origins to call the vault HTTP surface.", "off"),
    "OPENCLAW_VAULT_KEY": (BEHAVIOUR, "Vault key material supplied through the environment. Only honoured with the opt-in below, and only when no key file is set.", ""),
    "OPENCLAW_VAULT_ALLOW_ENV_KEY": (BEHAVIOUR, "Opt in to reading vault key material from the environment.", "off"),
    "OPENCLAW_VAULT_KEY_ID": (BEHAVIOUR, "Identifier recorded for an environment-supplied vault key.", "`environment-v1`"),
    "PLAYER_ONE_TMUX_SOCKET_DIR": (BEHAVIOUR, "Socket directory shipped skills use for their terminal sessions.", ""),
    "PLAYER_ONE_TWITCH_ACCESS_TOKEN": (BEHAVIOUR, "Access token for the Twitch channel.", ""),
    "OPENCLAW_GATEWAY_URL": (LISTENER, "Public origin of the installation, used for outbound calls back to the runtime and as a fallback public URL. Deliberately not paired with `PLAYER_ONE_GATEWAY_URL`, which names a different address; pairing them would let an internal address become the public one.", ""),
    "FOLD_URL": (SERVICE, "Semantic index endpoint.", "from config"),
    "FOLD_ENDPOINTS": (SERVICE, "Multiple semantic index endpoints with their credentials.", ""),
    "SEARCH_INDEXER_URL": (SERVICE, "Full-text search service endpoint.", "from config"),
    "SEARCH_INDEXER_API_KEY": (SERVICE, "Key presented to the full-text search service.", ""),
    "VOICE_BOT_URL": (SERVICE, "Internal tunnel endpoint the runtime connects out to on start. Voice mode is hidden without it.", ""),
    "VOICE_BOT_PUBLIC_URL": (SERVICE, "Browser-facing URL of the voice service, returned to the web UI.", ""),
    "CLAWDBOT_GATEWAY_TOKEN": (SERVICE, "Historical spelling of the listener token, read as a fallback by the voice tunnel.", ""),
    "FLOWDOWN_CLI_PATH": (SERVICE, "Path to the flow runtime CLI.", "the bundled CLI"),
    "FLOWDOWN_RUNTIME_JS_DIR": (SERVICE, "Directory holding the compiled flow runtime.", "the bundled directory"),
    "FLOWDOWN_BACKBONES_DIR": (SERVICE, "Directory holding the flow backbones.", "the bundled directory"),
    "FLOWDOWN_APP_DATA_ROOT": (SERVICE, "Root for data a flow writes.", "`<stateDir>/flowdown-app-data`"),
    "FLOWDOWN_LINT_PROMPT_PATH": (SERVICE, "Prompt file used by the flow linter.", "the bundled prompt"),
    "FLOWDOWN_AGENT_GATEWAY_WS_URL": (SERVICE, "WebSocket the flow runtime uses to reach the runtime.", "loopback on the configured port"),
    "FLOWDOWN_AGENT_GATEWAY_TOKEN": (SERVICE, "Token the flow runtime presents on that connection.", ""),
    "FLOWDOWN_CONDUCTOR_SPAWN": (SERVICE, "Run a flow through the conductor rather than in process.", "off"),
    "FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS": (SERVICE, "Stop a flow sending channel messages and questions to people. Used when exercising a flow.", "off"),
    "FLOWDOWN_ACCEPTANCE_SMOKE": (SERVICE, "Acceptance smoke mode for the flow channel sender.", "off"),
    "OPENCLAW_URL": (SERVICE, "Endpoint the flow compiler calls for its model pass.", "the local runtime"),
    "OPENCLAW_TOKEN": (SERVICE, "Token for that call.", ""),
    "OPENCLAW_MODEL": (SERVICE, "Model the flow compiler asks for.", "`default`"),
    "OPENCLAW_APNS_KEY_ID": (SERVICE, "Push notification key id.", ""),
    "OPENCLAW_APNS_TEAM_ID": (SERVICE, "Push notification team id.", ""),
    "OPENCLAW_APNS_PRIVATE_KEY": (SERVICE, "Push notification signing key.", ""),
    "OPENCLAW_APNS_PRIVATE_KEY_P8": (SERVICE, "Push notification signing key in its file format.", ""),
    "OPENCLAW_APNS_PRIVATE_KEY_PATH": (SERVICE, "Path to the push notification signing key.", ""),
    "OPENCLAW_APNS_RELAY_BASE_URL": (SERVICE, "Push relay endpoint.", ""),
    "OPENCLAW_APNS_RELAY_ALLOW_HTTP": (SERVICE, "Allow an unencrypted push relay endpoint.", "off"),
    "OPENCLAW_APNS_RELAY_TIMEOUT_MS": (SERVICE, "Push relay request timeout.", "from config"),
    "PLAYER_ONE_FCM_SERVICE_ACCOUNT_JSON": (SERVICE, "Firebase service account, inline, for sending Android notifications directly.", ""),
    "PLAYER_ONE_FCM_SERVICE_ACCOUNT_PATH": (SERVICE, "Path to the Firebase service account file.", ""),
    "PLAYER_ONE_FCM_RELAY_BASE_URL": (SERVICE, "Relay endpoint for Android notifications.", "from config"),
    "PLAYER_ONE_FCM_RELAY_ALLOW_HTTP": (SERVICE, "Allow an unencrypted relay endpoint for Android notifications, on loopback only.", "off"),
    "PLAYER_ONE_FCM_RELAY_TIMEOUT_MS": (SERVICE, "Android notification relay request timeout.", "from config"),
    "MATRIX_HOMESERVER": (SERVICE, "Matrix homeserver, read during channel migration.", ""),
    "MATRIX_USER_ID": (SERVICE, "Matrix user id, read during channel migration.", ""),

    # --- diagnostics ---
    "PLAYER_ONE_LOG_LEVEL": (DIAG, "Log level for the process.", "from config"),
    "OPENCLAW_DEBUG_HEALTH": (DIAG, "Verbose output from the health command.", "off"),
    "OPENCLAW_DEBUG_MEMORY_EMBEDDINGS": (DIAG, "Log memory embedding work.", "off"),
    "PLAYER_ONE_DEBUG_INGRESS_TIMING": (DIAG, "Log per-stage timing for an inbound message.", "off"),
    "PLAYER_ONE_CHAT_HISTORY_PERF": (DIAG, "Log timing for chat history reads.", "off"),
    "PLAYER_ONE_SESSION_READALL_DEBUG": (DIAG, "Log timing for full session reads.", "off"),
    "PLAYER_ONE_TURN_TIMING": (DIAG, "Log per-turn timing.", "off"),
    "PLAYER_ONE_BOOT_TRACE": (DIAG, "Trace module loading during boot.", "off"),
    "PLAYER_ONE_BOOT_GC": (DIAG, "Force a garbage collection during boot profiling. Set to `on`.", "off"),
    "PLAYER_ONE_BOOT_HEAPSNAPSHOT": (DIAG, "Write a heap snapshot during boot.", "off"),
    "OPENCLAW_CHAT_TRACE": (DIAG, "Trace chat message handling.", "off"),
    "OPENCLAW_CACHE_TRACE": (DIAG, "Trace prompt cache behaviour.", "off"),
    "OPENCLAW_CACHE_TRACE_FILE": (DIAG, "File the cache trace is written to.", "under the state directory"),
    "OPENCLAW_CACHE_TRACE_PROMPT": (DIAG, "Include the prompt in the cache trace.", "from config"),
    "OPENCLAW_CACHE_TRACE_SYSTEM": (DIAG, "Include the system prompt in the cache trace.", "from config"),
    "OPENCLAW_CACHE_TRACE_MESSAGES": (DIAG, "Include messages in the cache trace.", "from config"),
    "OPENCLAW_RAW_STREAM": (DIAG, "Write the raw provider stream to disk.", "off"),
    "OPENCLAW_RAW_STREAM_PATH": (DIAG, "Where that raw stream is written.", "under the state directory"),
    "OPENCLAW_PLUGIN_LOADER_DEBUG_STACKS": (DIAG, "Include stack traces in plugin loader errors.", "off"),
    "OPENCLAW_CONFIG_DOC_BASELINE_DEBUG": (DIAG, "Log the config document baseline comparison.", "off"),
    "OPENCLAW_WATCH_MODE": (DIAG, "Marks the process as a file-watch run, recorded in the config audit trail.", "off"),
    "OPENCLAW_WATCH_SESSION": (DIAG, "Session identifier recorded with that audit entry.", ""),
    "OPENCLAW_WATCH_COMMAND": (DIAG, "Command recorded with that audit entry.", ""),
    "PLAYER_ONE_WATCHDOG_DRILL_BLOCK_AFTER_MS": (DIAG, "Deliberately block the event loop after this many milliseconds, so a watchdog restart can be observed. Only honoured when the watchdog is armed.", "off"),

    # --- development switches ---
    "PLAYER_ONE_DEV_FAKE_PROVIDER": (DEV, "Start the loopback echo provider used to exercise compaction and overflow. Leave unset on a live installation. Host or unit environment only (`isFixtureProviderEnvVarName`): refused in config `env.vars`, skill env and the state dir's `.env`.", "off"),
    "PLAYER_ONE_DEV_FAKE_PROVIDER_PORT": (DEV, "Port for that provider. Host or unit environment only (`isFixtureProviderEnvVarName`): refused in config `env.vars`, skill env and the state dir's `.env`.", "`19790`"),
    "PLAYER_ONE_DEV_FAKE_PROVIDER_FAIL_MODE": (DEV, "Failure mode it simulates.", "none"),
    "PLAYER_ONE_DEV_FAKE_PROVIDER_FAIL_EVERY": (DEV, "Fail every nth request.", "never"),
    "PLAYER_ONE_DEV_FAKE_PROVIDER_STREAM_FAIL_AFTER": (DEV, "Break the stream after this many chunks.", "never"),
    "PLAYER_ONE_BROWSER_LOGIN_DOCKER_IMAGE": (DEV, "Image used for the visible browser login handoff. A bare-metal host must build it.", ""),
    "PLAYER_ONE_BROWSER_LOGIN_DOCKER_PATH": (DEV, "Docker binary used for that handoff.", "`docker`"),
    "PLAYER_ONE_NOVNC_WEB_ROOT": (DEV, "Web root for the noVNC viewer in that handoff.", "`/usr/share/novnc`"),
    "PLAYER_ONE_WEBSOCKIFY_PATH": (DEV, "websockify binary for that handoff.", "`websockify`"),
    "PLAYER_ONE_XTIGERVNC_PATH": (DEV, "VNC server binary for that handoff.", "`Xtigervnc`"),
    "PLAYER_ONE_VNCPASSWD_PATH": (DEV, "VNC password tool for that handoff.", "`vncpasswd`"),
    "PLAYER_ONE_OPENBOX_PATH": (DEV, "Window manager for that handoff.", "`openbox`"),
    "PLAYER_ONE_WMCTRL_PATH": (DEV, "Window control tool for that handoff.", "`wmctrl`"),
    "PLAYER_ONE_XSET_PATH": (DEV, "X settings tool for that handoff.", "`xset`"),
    "OPENCLAW_TEST_FAST": (DEV, "Keep databases in memory for a fast test run.", "off"),
    "OPENCLAW_TEST_CONSOLE": (DEV, "Let log output through under the test runner.", "off"),
    "OPENCLAW_TEST_FILE_LOG": (DEV, "Write the log file under the test runner.", "off"),
    "OPENCLAW_TEST_RUNTIME_LOG": (DEV, "Log runtime start and stop under the test runner.", "off"),
    "OPENCLAW_TEST_MINIMAL_GATEWAY": (DEV, "Start the smallest usable runtime under the test runner.", "off"),
    "OPENCLAW_TEST_HANDSHAKE_TIMEOUT_MS": (DEV, "Handshake timeout under the test runner only.", ""),
    "OPENCLAW_TEST_ROUTING_DB": (DEV, "Routing database file for a test.", ""),
    "OPENCLAW_TEST_TAILSCALE_BINARY": (DEV, "Tailscale binary a test forces.", ""),
    "OPENCLAW_TEST_MEMORY_UNSAFE_REINDEX": (DEV, "Allow a memory reindex a test would otherwise refuse.", "off"),
    "OPENCLAW_TEST_VAULT_BOOT_MIGRATION": (DEV, "Run the vault boot migration under the test runner.", "off"),
    "OPENCLAW_TEST_CONFIG_OVERWRITE_LOG": (DEV, "Log config overwrites under the test runner.", "off"),
    "OPENCLAW_TEST_CONFIG_WRITE_ANOMALY_LOG": (DEV, "Log config write anomalies under the test runner.", "off"),
    "PLAYER_ONE_BETA": (DEV, "Install the beta channel.", "off"),
    "PLAYER_ONE_DRY_RUN": (DEV, "Print what the install script would do without doing it.", "off"),
    "PLAYER_ONE_GIT_UPDATE": (DEV, "Update the git checkout during install.", "on"),
    "PLAYER_ONE_GUM_VERSION": (DEV, "Version of the prompt helper the install script downloads.", "pinned in the script"),
    "PLAYER_ONE_INSTALL_METHOD": (DEV, "Install method the script uses.", "chosen by the script"),
    "PLAYER_ONE_INSTALL_SH_NO_RUN": (DEV, "Source the install script without running it.", "off"),
    "PLAYER_ONE_NO_ONBOARD": (DEV, "Skip onboarding after install.", "off"),
    "PLAYER_ONE_NO_PROMPT": (DEV, "Never prompt during install.", "off"),
    "PLAYER_ONE_NPM_LOGLEVEL": (DEV, "Log level for the package install.", "`error`"),
    "PLAYER_ONE_TAGLINE_INDEX": (DEV, "Pin the tagline the installer prints.", "random"),
    "PLAYER_ONE_VERBOSE": (DEV, "Verbose install output.", "off"),
    "PLAYER_ONE_VERIFY_INSTALL": (DEV, "Verify the install once it finishes.", "off"),
    "PLAYER_ONE_DOCKER_APT_PACKAGES": (DEV, "Extra Debian packages baked into the image.", "none"),
    "PLAYER_ONE_DOCKER_APT_UPGRADE": (DEV, "Set to `0` to skip the package upgrade during the image build.", "on"),
    "PLAYER_ONE_DOCKER_GPG_FINGERPRINT": (DEV, "Expected fingerprint of the Docker signing key during the image build.", "pinned in the Dockerfile"),
    "PLAYER_ONE_INSTALL_BROWSER": (DEV, "Install a browser into the image.", "off"),
    "PLAYER_ONE_INSTALL_DOCKER_CLI": (DEV, "Install the Docker CLI into the image.", "off"),
    "PLAYER_ONE_NODE_BOOKWORM_IMAGE": (DEV, "Base image for the build stages.", "pinned in the Dockerfile"),
    "PLAYER_ONE_NODE_BOOKWORM_DIGEST": (DEV, "Digest of that base image.", "pinned in the Dockerfile"),
    "PLAYER_ONE_NODE_BOOKWORM_SLIM_IMAGE": (DEV, "Slim base image for the runtime stage.", "pinned in the Dockerfile"),
    "PLAYER_ONE_NODE_BOOKWORM_SLIM_DIGEST": (DEV, "Digest of that slim base image.", "pinned in the Dockerfile"),
    "PLAYER_ONE_VARIANT": (DEV, "Image variant to build.", "`default`"),
}

# Names the runtime reads through a string constant rather than a direct
# `env.NAME` expression, so the scan above cannot see them. Each was confirmed
# by hand at the read site named in the last field.
LITERAL_EXTRA: dict[str, tuple[str, str, str, str]] = {
    "PLAYER_ONE_SEED_USERNAME": (LISTENER, "Seed account user name for the managed login flow. Without both seed names that flow has no account to create.", "`admin` in the reference deployment", "runtime/src/gateway/player-one-auth-service.ts"),
    "PLAYER_ONE_SEED_PASSWORD": (LISTENER, "Seed account password for the same flow.", "", "runtime/src/gateway/player-one-auth-service.ts"),
    "PLAYER_ONE_COMPAT_PUBLIC_PORT": (LISTENER, "Port of the public compatibility HTTP listener.", "`8080`", "runtime/src/gateway/server-runtime-state.ts"),
    "PLAYER_ONE_COMPAT_PUBLIC_HOST": (LISTENER, "Bind host for that listener.", "", "runtime/src/gateway/server-runtime-state.ts"),
    "PLAYER_ONE_COMPAT_INTERNAL_HOST": (LISTENER, "Bind host for the internal compatibility listener.", "", "runtime/src/gateway/server-runtime-state.ts"),
    "PLAYER_ONE_INTERNAL_SECRET_HEADER": (LISTENER, "Header the internal compatibility listener expects the shared secret in.", "the built-in header", "runtime/src/gateway/server-runtime-state.ts"),
    "PLAYER_ONE_GATEWAY_PASSWORD": (LISTENER, "Listener password, recognised as a platform credential name.", "", "runtime/src/vault/platform-credential-env.ts"),
    "OPENCLAW_GATEWAY_WS_COMPRESSION": (LISTENER, "WebSocket compression mode: `off`, `deflate` or `deflate-max`.", "from config", "runtime/src/gateway/ws-compression.ts"),
    "OPENCLAW_GATEWAY_WS_COMPRESSION_THRESHOLD": (LISTENER, "Message size above which compression is applied.", "the built-in threshold", "runtime/src/gateway/ws-compression.ts"),
    "PLAYER_ONE_RUNTIME_GATEWAY_URL": (SERVICE, "Loopback runtime URL a flow provider process is given.", "loopback on the configured port", "runtime/src/flowdown/runtime/provider-supervisor.ts"),
    "PLAYER_ONE_RUNTIME_GATEWAY_CAPABILITY": (SERVICE, "Capability token a flow provider process presents to the runtime.", "", "runtime/src/flowdown/runtime/provider-supervisor.ts"),
    "PLAYER_ONE_RUNTIME_GATEWAY_TOKEN": (SERVICE, "Listener token for that session, recognised as a platform credential name.", "", "runtime/src/vault/platform-credential-env.ts"),
    "PLAYER_ONE_FOLD_SEARCH_CONCURRENCY": (SERVICE, "Concurrent searches against one semantic index endpoint.", "the built-in width", "runtime/src/knowledge/fold-client.ts"),
    "FOLD_TOKEN": (SERVICE, "Token for the semantic index endpoint named by `FOLD_URL`.", "", "runtime/src/context-sources/service.ts"),
    "SEARCH_INDEXER_CONCURRENCY": (SERVICE, "Concurrent reads against the search service. `0` is unbounded.", "`2`", "runtime/src/search/search-indexer.ts"),
    "SEARCH_INDEXER_READ_TIMEOUT_MS": (SERVICE, "Read timeout against the search service.", "`10000`", "runtime/src/search/search-indexer.ts"),
    "SEARCH_INDEXER_WRITE_TIMEOUT_MS": (SERVICE, "Write timeout against the search service.", "`60000`", "runtime/src/search/search-indexer.ts"),
    "SEARCH_INDEXER_FULL_REINDEX_TIMEOUT_MS": (SERVICE, "Timeout for a full reindex request.", "`180000`", "runtime/src/search/search-indexer.ts"),
    "SEARCH_INDEXER_WORKSPACE_DEBOUNCE_MS": (SERVICE, "Debounce before a changed workspace is reindexed.", "`10000`", "runtime/src/search/search-indexer.ts"),
    "PLAYER_ONE_FLOW_INPUT_JSON": (SERVICE, "Input a flow run starts with, inline.", "", "runtime/src/flowdown/runtime/artifact-runner.ts"),
    "PLAYER_ONE_FLOW_INPUT_PATH": (SERVICE, "Input a flow run starts with, as a file.", "", "runtime/src/flowdown/runtime/artifact-runner.ts"),
    "PLAYER_ONE_RESUME_EVENT_JSON": (SERVICE, "Event a paused flow resumes with, inline.", "", "runtime/src/flowdown/runtime/artifact-runner.ts"),
    "PLAYER_ONE_RESUME_EVENT_PATH": (SERVICE, "Event a paused flow resumes with, as a file.", "", "runtime/src/flowdown/runtime/artifact-runner.ts"),
    "FLOWDOWN_DRY_RUN": (SERVICE, "Plan a flow without running its steps.", "off", "runtime/src/flowdown/runtime/artifact-runner.ts"),
    "FLOWDOWN_TEST_MODE": (SERVICE, "Run a flow in test mode.", "off", "runtime/src/flowdown/runtime/artifact-runner.ts"),
    "FLOWDOWN_RUNTIME_TIMEOUT_MS": (SERVICE, "Timeout for a flow run.", "the built-in timeout", "runtime/src/flowdown/runtime/artifact-runner.ts"),
    "FLOWDOWN_VAULT_BINDINGS_JSON": (SERVICE, "Vault bindings handed to a flow run.", "", "runtime/src/flowdown/runtime/artifact-runner.ts"),
    "PLAYER_ONE_BOOT_CONCURRENCY": (BEHAVIOUR, "How many boot tasks run at once.", "`2`", "runtime/src/infra/boot-profiler.ts"),
    "PLAYER_ONE_PI_DEFER_MODEL_RUNTIME_BOOTSTRAP": (BEHAVIOUR, "Defer the model runtime bootstrap until first use.", "off", "runtime/src/agents/pi-model-discovery.ts"),
    "PLAYER_ONE_VAULT_INSTALLATION_PROFILE": (BEHAVIOUR, "Vault installation profile: `legacy-compatible` or `vault-native`.", "the recorded profile", "runtime/src/vault/installation-profile.ts"),
    "OPENCLAW_BASH_PENDING_MAX_OUTPUT_CHARS": (BEHAVIOUR, "Cap on the output a background command keeps pending, clamped between 1000 and 200000.", "`30000`", "runtime/src/agents/bash-tools.exec-runtime.ts"),
    "OPENCLAW_BROWSER_CDP_SOURCE_RANGE": (BEHAVIOUR, "Source address range allowed to reach a sandboxed browser's debug port.", "", "runtime/src/agents/sandbox/browser.ts"),
    "OPENCLAW_BROWSER_NOVNC_PASSWORD": (BEHAVIOUR, "Password for the sandboxed browser's viewer. Generated per session when unset.", "generated", "runtime/src/agents/sandbox/novnc-auth.ts"),
    "OPENCLAW_PLUGIN_CATALOG_PATHS": (PATHS, "Extra paths searched for the channel plugin catalogue.", "", "runtime/src/channels/plugins/catalog.ts"),
    "OPENCLAW_MPM_CATALOG_PATHS": (PATHS, "Older spelling of `OPENCLAW_PLUGIN_CATALOG_PATHS`, read after it.", "", "runtime/src/channels/plugins/catalog.ts"),
    "OPENCLAW_CLI": (DEPLOY, "Marker set on the environment of a command the runtime runs, so a nested invocation can tell where it came from.", "", "runtime/src/infra/openclaw-exec-env.ts"),
    "OPENCLAW_NODE_OPTIONS_READY": (DEPLOY, "Marker that the boot re-exec has already applied `NODE_OPTIONS`.", "", "runtime/src/entry.respawn.ts"),
    "OPENCLAW_NODE_EXTRA_CA_CERTS_READY": (DEPLOY, "Marker that the boot re-exec has already applied `NODE_EXTRA_CA_CERTS`.", "", "runtime/src/entry.respawn.ts"),
    "OPENCLAW_DIAGNOSTICS": (DIAG, "Comma separated diagnostic flags.", "from config", "runtime/src/infra/diagnostic-flags.ts"),
    "PLAYER_ONE_WATCHDOG_RESTART_MARKER": (DIAG, "Marker a watchdog restart hook writes, turned into a journal line and a durable operator card on the next boot.", "", "runtime/src/infra/systemd-watchdog.ts"),
    "OPENCLAW_LIVE_TEST": (DEV, "Enable the tests that call a real provider.", "off", "runtime/src/agents/live-test-helpers.ts"),
    "PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL": (DEV, "Receiver URL for the connection test service.", "", "runtime/src/connections/player-one-test-service-oauth.ts"),
    "PLAYER_ONE_DEV_FAKE_COMPACTION_V2_FIXTURE": (DEV, "Fixture the fake provider replays for a compaction scenario.", "", "runtime/src/dev-fake/server.ts"),
    "PLAYER_ONE_DEV_FAKE_COMPACTION_V2_TRANSPORT_OK": (DEV, "Let that scenario report a healthy transport.", "off", "runtime/src/dev-fake/server.ts"),
    "FLOWDOWN_ACCEPTANCE_ATTEMPT_ID": (DEV, "Attempt id for a flow acceptance run.", "", "runtime/src/flowdown/runtime/artifact-runner.ts"),
    "FLOWDOWN_ACCEPTANCE_AGENT_FIXTURES_JSON": (DEV, "Agent fixtures for a flow acceptance run.", "", "runtime/src/flowdown/builds/acceptance.ts"),
    "FLOWDOWN_ACCEPTANCE_REQUIRE_AGENT_FIXTURES": (DEV, "Fail a flow acceptance run that has no fixtures.", "off", "runtime/src/flowdown/builds/acceptance.ts"),
}

# Credential names read directly rather than through the provider map.
EXTRA_CREDENTIAL_NAMES = [
    "CHUTES_CLIENT_ID", "CHUTES_CLIENT_SECRET", "MINIMAX_CODE_PLAN_KEY",
    "PLAYER_ONE_LIVE_GEMINI_KEY", "PLAYER_ONE_LIVE_OPENAI_KEY",
]

# Host environment the runtime reads and does not own, grouped for prose.
HOST_FAMILIES: list[tuple[str, list[str]]] = [
    ("Home, user and standard directories", [
        "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
        "PROGRAMFILES", "WINDIR", "USER", "USERNAME", "USERDOMAIN", "LOGNAME",
        "SUDO_USER", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_BIN_HOME",
    ]),
    ("Shell and command lookup", [
        "PATH", "PATHEXT", "SHELL", "BASH_VERSION", "ZSH_VERSION", "FISH_VERSION",
        "KSH_VERSION", "NU_VERSION", "NUSHELL_VERSION", "POWERSHELL_DISTRIBUTION_CHANNEL",
        "MSYSTEM",
    ]),
    ("Terminal capability and colour", [
        "TERM", "TERM_PROGRAM", "COLORTERM", "COLORFGBG", "NO_COLOR", "FORCE_COLOR",
        "WT_SESSION",
    ]),
    ("Where the process is running", [
        "KUBERNETES_SERVICE_HOST", "CODESPACES", "REMOTE_CONTAINERS", "GITHUB_ACTIONS",
        "SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY", "WSL_INTEROP", "WSL_DISTRO_NAME",
        "WSLENV", "DISPLAY", "WAYLAND_DISPLAY",
    ]),
    ("Node, package managers and toolchains", [
        "NODE_ENV", "NODE_OPTIONS", "NODE_NO_WARNINGS", "NODE_EXTRA_CA_CERTS",
        "NODE_USE_SYSTEM_CA", "NODE_DISABLE_COMPILE_CACHE", "NODE_LLAMA_CPP_SKIP_DOWNLOAD",
        "NPM_CONFIG_AUDIT", "NPM_CONFIG_CACHE", "NPM_CONFIG_FUND", "NPM_CONFIG_SCRIPT_SHELL",
        "NPM_CONFIG_UPDATE_NOTIFIER", "NVM_DIR", "BUN_INSTALL", "MISE_DATA_DIR",
        "HOMEBREW_PREFIX", "HOMEBREW_BREW_FILE", "CODEX_HOME", "CLOUDSDK_PYTHON",
    ]),
    ("Outbound proxies", ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"]),
    ("Service supervision", [
        "NOTIFY_SOCKET", "WATCHDOG_USEC", "LAUNCH_JOB_LABEL", "LAUNCH_JOB_NAME",
        "XPC_SERVICE_NAME",
    ]),
    ("Test runner", ["VITEST", "VITEST_POOL_ID"]),
]

HOST_NAMES = {name for _, names in HOST_FAMILIES for name in names}

# Credential names covered by the provider or integration tables, so they are
# not repeated in the runtime tables.
CREDENTIAL_TABLE_NAMES: set[str] = set()

TEST_MARKERS = (
    ".test.", ".bench.", ".suite.", "test-harness", "test-utils", "test-hints",
    "e2e-harness", "__tests__", "/testing/", "download-test-utils",
)

# The best read site for a name the heuristic below picks badly, usually
# because the owner reads the pair through the canon helper rather than a
# direct `env.NAME` expression.
READ_SITE_OVERRIDE = {
    "PLAYER_ONE_STATE_DIR": "runtime/src/canon/config-path.ts",
    "PLAYER_ONE_CONFIG_PATH": "runtime/src/canon/config-path.ts",
    "PLAYER_ONE_HOME": "runtime/src/infra/home-dir.ts",
    "PLAYER_ONE_GATEWAY_TOKEN": "runtime/src/gateway/server-runtime-config.ts",
    "PLAYER_ONE_GATEWAY_URL": "runtime/src/gateway/player-one-auth-service.ts",
    "PLAYER_ONE_PUBLIC_URL": "runtime/src/gateway/webhook-create.ts",
    "PLAYER_ONE_GATEWAY_PUBLIC_URL": "runtime/src/config/container-bootstrap.ts",
    "PLAYER_ONE_LOG_LEVEL": "runtime/src/logging/env-log-level.ts",
    "PLAYER_ONE_SERVICE_MARKER": "runtime/src/infra/supervisor-markers.ts",
    "FOLD_URL": "runtime/src/knowledge/fold-client.ts",
    "OPENCLAW_RAW_STREAM": "runtime/src/agents/pi-embedded-subscribe.raw-stream.ts",
    "OPENCLAW_RAW_STREAM_PATH": "runtime/src/agents/pi-embedded-subscribe.raw-stream.ts",
    "OPENCLAW_PLUGIN_DISCOVERY_CACHE_MS": "runtime/src/plugins/discovery.ts",
    "OPENCLAW_DISABLE_PLUGIN_DISCOVERY_CACHE": "runtime/src/plugins/discovery.ts",
    "OPENCLAW_PLUGIN_MANIFEST_CACHE_MS": "runtime/src/plugins/manifest-registry.ts",
    "OPENCLAW_DISABLE_PLUGIN_MANIFEST_CACHE": "runtime/src/plugins/manifest-registry.ts",
    "OPENCLAW_SUPPRESS_NOTES": "runtime/src/terminal/note.ts",
    "OPENCLAW_TEST_FAST": "runtime/src/player-one-db/database.ts",
    "PLAYER_ONE_CONFIG_DIR": "runtime/src/migrations/player-one-name-aliases.ts",
    "PLAYER_ONE_CRON_JOB_ID": "runtime/src/agents/bash-tools.exec.ts",
    "PLAYER_ONE_VAULT_ALLOW_LOOPBACK_ORIGINS": "runtime/src/vault/cors.ts",
    "PLAYER_ONE_RESTART_AT": "runtime/src/gateway/server-methods/system.ts",
    "PLAYER_ONE_EXTENSIONS": "Dockerfile",
    "PLAYER_ONE_TMUX_SOCKET_DIR": "the shipped skills that open terminal sessions",
}


def is_test_path(path: str) -> bool:
    base = os.path.basename(path)
    if base.endswith(".d.ts"):
        return True
    if base.startswith("test-"):
        return True
    return any(marker in path for marker in TEST_MARKERS)


ENV_READ_RE = re.compile(r"\benv\.([A-Z][A-Z0-9_]{2,})\b|\benv\[[\"']([A-Z][A-Z0-9_]{2,})[\"']\]")


def scan_runtime_reads(root: str) -> dict[str, dict[str, object]]:
    """name -> {files: {path: count}, line: first read line}"""
    found: dict[str, dict[str, object]] = {}
    src = os.path.join(root, "runtime", "src")
    for dirpath, _dirnames, filenames in os.walk(src):
        for filename in sorted(filenames):
            if not filename.endswith((".ts", ".js", ".cjs", ".mjs")):
                continue
            path = os.path.join(dirpath, filename)
            rel = os.path.relpath(path, root)
            if is_test_path(rel):
                continue
            with open(path, encoding="utf-8", errors="ignore") as handle:
                text = handle.read()
            for raw in text.split("\n"):
                stripped = raw.strip()
                if stripped.startswith(("//", "*", "/*")):
                    continue
                for match in ENV_READ_RE.finditer(raw):
                    name = match.group(1) or match.group(2)
                    entry = found.setdefault(name, {"files": defaultdict(int), "line": stripped})
                    entry["files"][rel] += 1  # type: ignore[index]
    return found


DEFAULT_PATTERNS = [
    re.compile(r"env\.[A-Z0-9_]+\?\.trim\(\)\s*\|\|\s*\"([^\"]+)\""),
    re.compile(r"env\.[A-Z0-9_]+\s*\?\?\s*\"([^\"]+)\""),
    re.compile(r"env\.[A-Z0-9_]+\s*\|\|\s*\"([^\"]+)\""),
]


def sniff_default(line: str) -> str:
    for pattern in DEFAULT_PATTERNS:
        match = pattern.search(line)
        if match and len(match.group(1)) < 40:
            return f"`{match.group(1)}`"
    return ""


def pick_file(files: dict[str, int]) -> str | None:
    """Best read site: most occurrences, then shortest path. Files whose path
    carries a provider name that may not be printed are skipped."""
    ranked = sorted(files.items(), key=lambda item: (-item[1], len(item[0]), item[0]))
    for path, _count in ranked:
        if not DROP_PATH_RE.search(path):
            return path
    return None


# --------------------------------------------------------------------------
# Source parsers

ALIAS_RE = re.compile(r"alias\(\s*\"(PLAYER_ONE_[A-Z0-9_]+)\"\s*,\s*\"(OPENCLAW_[A-Z0-9_]+)\"")


def read_canon_pairs(root: str) -> list[tuple[str, str]]:
    path = os.path.join(root, "runtime", "src", "canon", "env-names.ts")
    with open(path, encoding="utf-8") as handle:
        text = handle.read()
    pairs = ALIAS_RE.findall(text)
    seen: set[str] = set()
    ordered: list[tuple[str, str]] = []
    for player_one, legacy in pairs:
        if player_one in seen:
            continue
        seen.add(player_one)
        ordered.append((player_one, legacy))
    return ordered


PROVIDER_ENTRY_RE = re.compile(r"^\s*\"?([a-z0-9-]+)\"?:\s*\[([^\]]*)\],", re.M)


def read_provider_env(root: str) -> list[tuple[str, list[str]]]:
    entries: dict[str, list[str]] = {}
    for relative, marker in (
        ("runtime/src/plugins/bundled-provider-auth-env-vars.generated.ts",
         "BUNDLED_PROVIDER_AUTH_ENV_VAR_CANDIDATES"),
        ("runtime/src/secrets/provider-env-vars.ts",
         "CORE_PROVIDER_AUTH_ENV_VAR_CANDIDATES"),
    ):
        with open(os.path.join(root, relative), encoding="utf-8") as handle:
            text = handle.read()
        start = text.index(marker + " = {")
        end = text.index("\n}", start)
        block = text[start:end]
        for provider, names in PROVIDER_ENTRY_RE.findall(block):
            values = re.findall(r"\"([A-Z0-9_]+)\"", names)
            entries.setdefault(provider, [])
            for value in values:
                if value not in entries[provider]:
                    entries[provider].append(value)
    return sorted(entries.items())


BINDING_RE = re.compile(
    r"\{\s*envName:\s*\"([A-Z0-9_]+)\",\s*(?:channelId|pluginId):\s*\"([a-z0-9-]+)\",\s*"
    r"targetPath:\s*\"([^\"]+)\"",
)


def read_integration_env(root: str) -> list[tuple[str, str, str]]:
    path = os.path.join(root, "runtime", "src", "vault", "migration", "integration-env.ts")
    with open(path, encoding="utf-8") as handle:
        text = handle.read()
    rows = [(name, owner, target) for name, owner, target in BINDING_RE.findall(text)]
    return sorted(rows, key=lambda row: (row[1], row[0]))


def read_vite_vars(root: str) -> list[tuple[str, str]]:
    """VITE_* names and where each is read."""
    reads: dict[str, set[str]] = defaultdict(set)
    ui = os.path.join(root, "ui")
    targets = [os.path.join(ui, "src"), os.path.join(ui, "vite.config.ts"), os.path.join(ui, "index.html")]
    for target in targets:
        if os.path.isfile(target):
            files = [target]
        else:
            files = [
                os.path.join(dirpath, filename)
                for dirpath, _dirs, filenames in os.walk(target)
                for filename in filenames
                if filename.endswith((".ts", ".tsx", ".html"))
            ]
        for path in files:
            rel = os.path.relpath(path, root)
            if rel.endswith("vite-env.d.ts"):
                continue
            with open(path, encoding="utf-8", errors="ignore") as handle:
                text = handle.read()
            for name in set(re.findall(r"VITE_[A-Z0-9_]+", text)):
                reads[name].add(rel)
    return sorted((name, ", ".join(f"`{p}`" for p in sorted(paths))) for name, paths in reads.items())


def read_indexer_vars(root: str) -> list[tuple[str, str]]:
    path = os.path.join(root, "services", "search-indexer", "src", "config.ts")
    with open(path, encoding="utf-8") as handle:
        text = handle.read()
    names = sorted(set(re.findall(r"env\.(SEARCH_INDEXER_[A-Z0-9_]+)", text)))
    return [(name, "") for name in names]


GETENV_RE = re.compile(r"os\.getenv\(\s*\"([A-Z0-9_]+)\"(?:\s*,\s*\"([^\"]*)\")?")


def read_voice_vars(root: str) -> list[tuple[str, str]]:
    path = os.path.join(root, "services", "voice-bot", "src", "voice_bot", "config.py")
    with open(path, encoding="utf-8") as handle:
        text = handle.read()
    rows: dict[str, str] = {}
    for name, default in GETENV_RE.findall(text):
        rows.setdefault(name, f"`{default}`" if default else "")
    return sorted(rows.items())


def read_go_env(root: str) -> list[str]:
    vault = os.path.join(root, "services", "vault")
    names: set[str] = set()
    for dirpath, _dirs, filenames in os.walk(vault):
        for filename in filenames:
            if not filename.endswith(".go") or filename.endswith("_test.go"):
                continue
            with open(os.path.join(dirpath, filename), encoding="utf-8", errors="ignore") as handle:
                text = handle.read()
            names.update(re.findall(r"os\.(?:Getenv|LookupEnv)\(\"([A-Za-z0-9_]+)\"\)", text))
    return sorted(names)


def read_docker_args(root: str, relative: str) -> list[tuple[str, str, str]]:
    path = os.path.join(root, relative)
    rows: list[tuple[str, str, str]] = []
    seen: set[str] = set()
    with open(path, encoding="utf-8") as handle:
        for raw in handle:
            match = re.match(r"\s*(ARG|ENV)\s+([A-Z][A-Z0-9_]*)=?(.*)$", raw)
            if not match:
                continue
            kind, name, value = match.groups()
            if name in seen:
                continue
            seen.add(name)
            rows.append((name, kind, value.strip().strip('"')))
    return rows


def read_compose_env(root: str) -> dict[str, list[str]]:
    """service -> environment keys, from the deployment compose file."""
    path = os.path.join(root, "deploy", "docker-compose.yml")
    services: dict[str, list[str]] = {}
    current = None
    in_environment = False
    with open(path, encoding="utf-8") as handle:
        for raw in handle:
            service = re.match(r"^  ([a-z0-9-]+):\s*$", raw)
            if service:
                current = service.group(1)
                services.setdefault(current, [])
                in_environment = False
                continue
            if re.match(r"^    environment:\s*$", raw):
                in_environment = True
                continue
            if re.match(r"^    [a-z]", raw):
                in_environment = False
                continue
            if in_environment and current:
                key = re.match(r"^      ([A-Z][A-Za-z0-9_]*):", raw)
                if key:
                    services[current].append(key.group(1))
    return services


# --------------------------------------------------------------------------
# Rendering

def row(cells: list[str]) -> str:
    return "| " + " | ".join(cell if cell else "" for cell in cells) + " |"


def table(header: list[str], rows: list[list[str]]) -> str:
    lines = [row(header), row(["---"] * len(header))]
    lines.extend(row(cells) for cells in rows)
    return "\n".join(lines)


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    root = os.path.abspath(sys.argv[1])
    out = sys.argv[2] if len(sys.argv) > 2 else os.path.join(
        root, ".local", "docs", "player_one", "technical", "reference", "environment.md"
    )

    try:
        commit = subprocess.run(
            ["git", "-C", root, "rev-parse", "--short=8", "HEAD"],
            capture_output=True, text=True, check=True,
        ).stdout.strip()
    except Exception:
        commit = "unknown"

    pairs = read_canon_pairs(root)
    legacy_of = {player_one: legacy for player_one, legacy in pairs}
    reads = scan_runtime_reads(root)
    providers = read_provider_env(root)
    integrations = read_integration_env(root)

    for _provider, names in providers:
        CREDENTIAL_TABLE_NAMES.update(names)
    for name, _owner, _target in integrations:
        CREDENTIAL_TABLE_NAMES.add(name)
    CREDENTIAL_TABLE_NAMES.update(EXTRA_CREDENTIAL_NAMES)

    dropped_by_name: list[str] = []
    dropped_by_path: list[str] = []
    uncurated: list[str] = []

    grouped: dict[str, list[list[str]]] = defaultdict(list)
    for name in sorted(reads):
        if DROP_NAME_RE.search(name):
            dropped_by_name.append(name)
            continue
        if name in HOST_NAMES:
            continue
        entry = reads[name]
        path = READ_SITE_OVERRIDE.get(name) or pick_file(entry["files"])  # type: ignore[arg-type]
        if path is None:
            dropped_by_path.append(name)
            continue
        if name in CREDENTIAL_TABLE_NAMES:
            continue
        group, meaning, default = CURATED.get(name, ("", "", ""))
        if not group:
            uncurated.append(name)
            group = BEHAVIOUR
        if not default:
            default = sniff_default(str(entry["line"]))
        legacy = legacy_of.get(name, "")
        grouped[group].append([
            f"`{name}`",
            f"`{legacy}`" if legacy else "",
            meaning,
            default,
            f"`{path}`",
        ])

    # Names read through a string constant, which the scan cannot see.
    for name, (group, meaning, default, path) in LITERAL_EXTRA.items():
        if name in reads or DROP_NAME_RE.search(name):
            continue
        legacy = legacy_of.get(name, "")
        grouped[group].append([
            f"`{name}`", f"`{legacy}`" if legacy else "", meaning, default, f"`{path}`",
        ])

    # Names that are canon pairs but whose read site is a shell script or the
    # Dockerfile rather than TypeScript still belong on the page.
    for player_one, legacy in pairs:
        if player_one in reads or DROP_NAME_RE.search(player_one):
            continue
        if player_one in CREDENTIAL_TABLE_NAMES or player_one in LITERAL_EXTRA:
            continue
        group, meaning, default = CURATED.get(player_one, ("", "", ""))
        if not group:
            uncurated.append(player_one)
            group = DEV
        site = READ_SITE_OVERRIDE.get(player_one)
        grouped[group].append([
            f"`{player_one}`", f"`{legacy}`", meaning, default,
            f"`{site}`" if site and site.endswith((".ts", "Dockerfile")) else (site or "install and container scripts"),
        ])

    for rows in grouped.values():
        rows.sort(key=lambda cells: cells[0])

    vite = read_vite_vars(root)
    indexer = read_indexer_vars(root)
    voice = read_voice_vars(root)
    vault_env = read_go_env(root)
    compose = read_compose_env(root)
    image_args = read_docker_args(root, "Dockerfile")

    header = [
        "Name", "Legacy alias", "Meaning", "Default", "Read in",
    ]

    parts: list[str] = []
    parts.append("# Environment variables\n")
    parts.append(
        "Every environment variable the runtime, the web UI build and the services read, "
        "with what it does, its default and the file that reads it. "
        "How a value gets into the process, and how it relates to the config document, "
        "is on [Configuration](../runtime/configuration.md); this page is the list that page defers to.\n"
    )
    parts.append(
        "The lists are generated from the source tree at commit `" + commit + "` by a script that "
        "collects the canon alias table, every environment read under `runtime/src`, the generated "
        "provider credential map, the channel credential registry, the UI sources, the two service "
        "configs, the Dockerfiles and the deployment compose file. Meanings are hand written from a "
        "comment or a default in the code; a cell is left blank rather than guessed. No value is "
        "printed anywhere on this page.\n"
    )

    parts.append("## Where a value comes from\n")
    parts.append(
        "Four sources fill the process environment, in this order. Nothing later overwrites something "
        "already set.\n"
    )
    parts.append(
        "1. The process environment as the runtime was started: a container `environment` block, a "
        "systemd unit, a launchd plist, a Scheduled Task, or the shell.\n"
        "2. `.env` in the working directory.\n"
        "3. `.env` in the state directory. The same file is read by `readStateDirDotEnvVars` when an "
        "installer embeds variables into a service definition, which normalises the keys and drops "
        "names that are unsafe to persist.\n"
        "4. `env.vars` in the config document, plus bare string keys directly under `env`. A value "
        "still holding an unresolved `${VAR}` is skipped rather than written literally.\n"
    )
    parts.append(
        "Two further rules matter. `${VAR}` references inside string values in the config document are "
        "substituted from the process environment as the document loads, so a variable can carry a "
        "value into configuration without being stored there. And `env.shellEnv.enabled` opts into "
        "importing a fixed list of provider and channel keys from a login shell at boot; it is off "
        "unless asked for, and the list is `SHELL_ENV_EXPECTED_KEYS` in `runtime/src/config/io.ts`.\n"
    )
    parts.append(
        "Secrets are better held in the vault than in the environment. A config value that names a "
        "secret is a `SecretRef`, and `{source: \"env\", id: \"<NAME>\"}` is one of its four sources; "
        "see [Vault](../subsystems/vault.md).\n"
    )

    parts.append("## Two spellings\n")
    parts.append(
        "A fresh install uses the `PLAYER_ONE_` names below. An installation created before the rename still "
        "answers to the `OPENCLAW_` spelling, and will until the compatibility window is closed by an "
        "explicit decision. The pairs are stated in one place, `runtime/src/canon/env-names.ts`, and "
        "nowhere else.\n"
    )
    parts.append(
        "1. `readPlayerOneEnv` returns the `PLAYER_ONE_` value when it has one, else the `OPENCLAW_` value.\n"
        "2. `applyPlayerOneEnvAliases` runs at module evaluation in every process, suppressed only under "
        "the test runner, and fills both spellings from whichever one carries a value. It is what "
        "makes a bare read of either name work on bare metal, in a daemon unit and in a development "
        "shell, where no start script runs first.\n"
        "3. `deploy/start.sh` does the same mapping for containers, from the same table.\n"
        "4. A read satisfied by the legacy spelling logs one `[deprecated-env]` line per name per boot. "
        "That line is how a fleet operator finds the installations still on old names.\n"
    )
    parts.append(
        f"There are {len(pairs) - len([p for p in pairs if DROP_NAME_RE.search(p[0])])} pairs.\n"
    )
    parts.append(table(["Name", "Legacy alias"], [
        [f"`{player_one}`", f"`{legacy}`"] for player_one, legacy in pairs
        if not DROP_NAME_RE.search(player_one)
    ]))
    parts.append("")
    parts.append(
        "Three of them are read by the path resolver itself, so they work on any layout with no boot "
        "script involved: `PLAYER_ONE_STATE_DIR`, `PLAYER_ONE_CONFIG_PATH` and `PLAYER_ONE_HOME`.\n"
    )

    sections = [
        (PATHS, "Paths and roots", "Where the installation keeps its files. Everything else resolves from these, through the resolvers in `runtime/src/canon/paths.ts`."),
        (LISTENER, "The listener and platform integration", "The runtime's own network surface, and the addresses it reports to clients."),
        (DEPLOY, "Deployment, supervision and updates", "How the process is started, restarted and upgraded."),
        (BEHAVIOUR, "Behaviour and limits", "Runtime behaviour that is not expressed in the config document. Most of these exist for tuning a live installation without a deploy."),
        (SERVICE, "Reaching the other services", "How the runtime finds the search, voice, memory and flow components."),
        (DIAG, "Diagnostics and tracing", "All off unless set. Each writes extra output; several write files under the state directory."),
        (DEV, "Development, install and image build", "Developer and packaging switches. Setting one on a live installation is not supported."),
    ]
    parts.append("## Runtime\n")
    parts.append(
        "Read by the runtime process, unless the row says otherwise. A blank meaning is a variable the "
        "code carries no statement of intent for.\n"
    )
    for group, title, blurb in sections:
        rows = grouped.get(group, [])
        if not rows:
            continue
        parts.append(f"### {title}\n")
        parts.append(blurb + "\n")
        parts.append(table(header, rows))
        parts.append("")

    parts.append("### Credentials for model and tool providers\n")
    parts.append(
        "Provider keys are recognised by provider id. The map is generated from the extension manifests "
        "into `runtime/src/plugins/bundled-provider-auth-env-vars.generated.ts` and merged with the "
        "core entries in `runtime/src/secrets/provider-env-vars.ts`. The first name listed for a "
        "provider wins. Beyond these, a provider also accepts `PLAYER_ONE_LIVE_<PROVIDER>_KEY` for a single "
        "key and `<PROVIDER>_API_KEY_<n>` for a rotation set, derived by "
        "`getProviderRotationEnvSpec`.\n"
    )
    parts.append(
        "Setting a provider key in the environment is the fallback path. The supported path is to "
        "connect the provider, which stores the credential in the vault; see "
        "[Models, providers and routing](../subsystems/models.md).\n"
    )
    provider_rows = []
    dropped_providers = []
    for provider, names in providers:
        kept = [n for n in names if not DROP_NAME_RE.search(n)]
        if not kept:
            dropped_providers.append(provider)
            continue
        provider_rows.append([f"`{provider}`", ", ".join(f"`{n}`" for n in kept)])
    parts.append(table(["Provider id", "Names accepted, in order"], provider_rows))
    parts.append("")
    parts.append(
        "Five more credential names are read directly rather than through that map: "
        + ", ".join(f"`{n}`" for n in EXTRA_CREDENTIAL_NAMES)
        + ". The first two are the OAuth client pair for `chutes`, the third is an alternative "
        "plan key for `minimax`, and the last two are single live keys under the rotation "
        "naming above.\n"
    )

    parts.append("### Credentials for channels and plugins\n")
    parts.append(
        "The registry in `runtime/src/vault/migration/integration-env.ts` maps a credential name to "
        "the config path it belongs at. A bundled extension reads the name directly at boot, and the "
        "vault migration moves a value it finds into the vault and rewrites the config path to a "
        "reference. Matrix also accepts a per-account name of the form "
        "`MATRIX_<ACCOUNT>_ACCESS_TOKEN`.\n"
    )
    integration_rows = [
        [f"`{name}`", f"`{owner}`", f"`{target}`"]
        for name, owner, target in integrations
        if not DROP_NAME_RE.search(name)
    ]
    parts.append(table(["Name", "Channel or plugin", "Config path it fills"], integration_rows))
    parts.append("")
    parts.append(
        "A sandboxed agent does not see these. `runtime/src/agents/sandbox/sanitize-env-vars.ts` "
        "blocks the names it lists plus anything ending in `API_KEY`, `TOKEN`, `PASSWORD`, "
        "`PRIVATE_KEY` or `SECRET`, and lets only a short allow list through.\n"
    )
    parts.append(
        "A separate policy protects the process itself rather than its credentials. "
        "`runtime/src/infra/host-env-security.ts` reads "
        "`runtime/src/infra/host-env-security-policy.json` and refuses 30 names that change how a "
        "process loads code (`NODE_OPTIONS`, `PYTHONPATH`, `BASH_ENV` and the like), the prefixes "
        "`LD_`, `DYLD_` and `BASH_FUNC_`, and a further 42 names plus the `GIT_CONFIG_` and "
        "`NPM_CONFIG_` prefixes when they arrive as an override. That is why `.env` in the state "
        "directory cannot smuggle one into a service definition.\n"
    )

    parts.append("### Host environment the runtime reads and does not own\n")
    parts.append(
        "These are set by the operating system, the shell, the supervisor or the toolchain. The "
        "runtime reads them to work out where it is running and what it may use. Setting one changes "
        "the runtime's behaviour only as far as it changes the host's.\n"
    )
    for title, names in HOST_FAMILIES:
        present = [n for n in names if n in reads]
        if not present:
            continue
        parts.append(f"- **{title}.** " + ", ".join(f"`{n}`" for n in present) + ".")
    parts.append("")

    parts.append("## Web UI build\n")
    parts.append(
        "Vite inlines these at build time, so changing one means rebuilding the UI image. They are "
        "declared in `ui/src/vite-env.d.ts` and passed as build arguments in `Dockerfile.ui`.\n"
    )
    vite_meanings = {
        "VITE_PLAYER_ONE_AUTH_URL": "Origin the UI sends authentication and device calls to.",
        "VITE_SIDECAR_URL": "Legacy deployment alias for `VITE_PLAYER_ONE_AUTH_URL`. Pointing it at a remote installation is how the development server runs against one.",
        "VITE_SITE_URL": "Public site URL, substituted into the social preview tags in `index.html`.",
        "VITE_APP_VERSION": "Version string shown on the Settings page. The image build passes the build version.",
        "VITE_ENABLE_DEVELOPMENT": "Shows the Development entry in the sidebar. Off unless set to `1` or `true`.",
        "VITE_CHAT_DEBUG": "Chat debug logging in the browser console.",
        "VITE_NO_HTTPS": "Serve the development server over plain HTTP instead of the local certificate.",
        "VITE_GATEWAY_TOKEN": "Declared for an optional development auto-login. No component reads it at this commit.",
        "VITE_GATEWAY_URL_HINT": "Declared alongside it, and likewise unread at this commit.",
        "VITE_API_URL": "Declared as a build argument in `Dockerfile.ui` and read by no source file at this commit.",
        "VITE_AUTH_MODE": "Declared as a build argument in `Dockerfile.ui` and read by no source file at this commit.",
    }
    vite_names = sorted(set([n for n, _ in vite] + ["VITE_API_URL", "VITE_AUTH_MODE"]))
    vite_reads = dict(vite)
    parts.append(table(["Name", "Meaning", "Read in"], [
        [f"`{name}`", vite_meanings.get(name, ""), vite_reads.get(name, "`Dockerfile.ui`")]
        for name in vite_names
    ]))
    parts.append("")

    parts.append("## Services\n")
    parts.append("### Search indexer\n")
    parts.append(
        "Every setting is an environment variable; there is no config file. `loadConfig` in "
        "`services/search-indexer/src/config.ts` validates them, and `services/search-indexer/.env.example` "
        "carries a worked set. Two names still spell the runtime's old name.\n"
    )
    indexer_meanings = {
        "SEARCH_INDEXER_PORT": ("HTTP port.", "`4318`"),
        "SEARCH_INDEXER_API_KEY": ("Key callers must present. Empty means no authentication.", "empty"),
        "SEARCH_INDEXER_DB_PATH": ("SQLite database file. Required.", ""),
        "SEARCH_INDEXER_GATEWAY_URL": ("Runtime endpoint it reads history from.", "loopback on the runtime port"),
        "SEARCH_INDEXER_GATEWAY_API_KEY_FILE": ("File holding the runtime-issued history read credential. Mount its directory read only.", "`<stateDir>/service-credentials/search-indexer-history-read.token`"),
        "SEARCH_INDEXER_GATEWAY_REQUEST_TIMEOUT_MS": ("Request timeout against the runtime.", "`30000`"),
        "SEARCH_INDEXER_GATEWAY_HEALTH_URL": ("Health endpoint to wait on before the first sweep. Without it a fixed startup delay is used.", "unset"),
        "SEARCH_INDEXER_SESSION_PACE_MS": ("Pause between sessions during a sweep, to keep the box responsive.", "`25`"),
        "SEARCH_INDEXER_REINDEX_INTERVAL_MS": ("Delta reconciliation cadence.", "`3600000`"),
        "SEARCH_INDEXER_FULL_SWEEP_RETRY_DELAY_MS": ("Pause before retrying a full sweep that failed part way. `0` disables the self-retry; the hourly tick still resumes it.", "`300000`"),
        "SEARCH_INDEXER_OPENCLAW_CONFIG_PATH": ("Config file it reads. Required.", ""),
        "SEARCH_INDEXER_OPENCLAW_STATE_DIR": ("State directory it reads. Required.", ""),
        "SEARCH_INDEXER_PLUGIN_DB_PATH": ("Orchestration database it reads. Required.", ""),
        "SEARCH_INDEXER_WORKSPACE_BASE_PATH": ("Workspace root it reads. Required.", ""),
        "SEARCH_INDEXER_HOME_DIR": ("Home directory it resolves relative paths against.", "unset"),
        "SEARCH_INDEXER_LOG_LEVEL": ("One of `debug`, `info`, `warn`, `error`.", "`info`"),
    }
    parts.append(table(["Name", "Meaning", "Default"], [
        [f"`{name}`", indexer_meanings.get(name, ("", ""))[0], indexer_meanings.get(name, ("", ""))[1]]
        for name, _ in indexer
    ]))
    parts.append("")

    parts.append("### Voice bot\n")
    parts.append(
        "The voice service is Python and reads its whole configuration from the environment in "
        "`services/voice-bot/src/voice_bot/config.py`, which also loads a `.env` beside the service "
        "without overriding anything already set. It accepts the runtime listener token under both "
        "spellings.\n"
    )
    voice_meanings = {
        "PLAYER_ONE_GATEWAY_TOKEN": "Runtime listener token, used as the chat API key when none is set.",
        "OPENCLAW_GATEWAY_TOKEN": "Legacy spelling of the same token.",
        "VOICE_BOT_HOST": "Bind address.",
        "VOICE_BOT_PORT": "Bind port.",
        "VOICE_BOT_LOG_LEVEL": "Log level.",
        "VOICE_BOT_LOG_PATH": "Log file.",
        "VOICE_BOOT_MODE": "Boot mode. `live` starts the pipeline.",
        "VOICE_CHAT_TARGET": "What the voice pipeline talks to.",
        "VOICE_CHAT_API_BASE_URL": "Chat endpoint.",
        "VOICE_CHAT_API_KEY": "Key for that endpoint. Falls back to the listener token.",
        "VOICE_CHAT_DEFAULT_MODEL": "Model, only used against a plain OpenAI-compatible endpoint. Against the runtime the Model Router picks per turn, so setting it overrides the operator's voice route.",
        "VOICE_DEFAULT_AGENT_ID": "Agent a call is routed to.",
        "VOICE_DEFAULT_LLM_PROVIDER": "Provider family for the conversation model.",
        "VOICE_DEFAULT_LLM_MODEL": "Conversation model.",
        "VOICE_DEFAULT_STT_PROVIDER": "Speech to text provider.",
        "VOICE_DEFAULT_STT_MODEL": "Speech to text model.",
        "VOICE_DEFAULT_STT_LANGUAGE": "Speech to text language.",
        "VOICE_DEFAULT_TTS_PROVIDER": "Text to speech provider.",
        "VOICE_DEFAULT_TTS_MODEL": "Text to speech model.",
        "VOICE_DEFAULT_TTS_VOICE_ID": "Voice.",
        "VOICE_DEFAULT_TTS_INSTRUCTIONS": "Delivery instructions for the voice.",
        "VOICE_STT_BASE_URL": "Endpoint for the speech to text provider, for a test or local stand-in. The key comes only with each call, from the provider's connection: there is no `VOICE_STT_API_KEY` or `VOICE_TTS_API_KEY`.",
        "VOICE_TTS_BASE_URL": "Endpoint for the text to speech provider.",
    }
    parts.append(table(["Name", "Meaning", "Default"], [
        [f"`{name}`", voice_meanings.get(name, ""), default or "unset"]
        for name, default in voice
    ]))
    parts.append("")

    parts.append("### Vault\n")
    if vault_env:
        parts.append("The vault broker reads: " + ", ".join(f"`{n}`" for n in vault_env) + ".\n")
    else:
        parts.append(
            "The vault broker reads no environment variables. It is configured entirely by command "
            "line flags: `--control-socket`, `--data-socket`, `--gateway-uid` and "
            "`--authorization-timeout` on `broker`, `--control-socket` and `--timeout` on `health` "
            "(`services/vault/internal/app/run.go`). Deliberate: the broker runs under its own user, "
            "and an environment it does not read is an environment that cannot leak into it. The "
            "runtime side of the vault is configured by the `PLAYER_ONE_VAULT_*` variables above.\n"
        )

    parts.append("## Container and compose\n")
    parts.append(
        "The tenant image sets these in `Dockerfile`. A self-hoster overrides an `ARG` at build time "
        "with `--build-arg` and an `ENV` at run time in the container environment. The names that "
        "point language toolchains at one writable tree are set so that the agent can install a tool "
        "without writing outside the state volume.\n"
    )
    interesting_args = [
        (name, kind, value) for name, kind, value in image_args
        if not DROP_NAME_RE.search(name)
    ]
    def image_value(value: str) -> str:
        if not value:
            return "empty"
        if "sha256:" in value or re.fullmatch(r"[0-9a-f]{12,}", value) or len(value) >= 60:
            return "pinned in the Dockerfile"
        return f"`{value}`"

    parts.append(table(["Name", "Kind", "Value in the image"], [
        [f"`{name}`", kind, image_value(value)] for name, kind, value in interesting_args
    ]))
    parts.append("")
    parts.append(
        "`deploy/docker-compose.yml` is the reference deployment and shows which variable each "
        "service is given. The keys it sets, by service:\n"
    )
    for service in sorted(compose):
        keys = [k for k in compose[service] if not DROP_NAME_RE.search(k)]
        if not keys:
            continue
        parts.append(f"- **{service}.** " + ", ".join(f"`{k}`" for k in sorted(set(keys))) + ".")
    parts.append("")
    parts.append(
        "The `ui` service in the same file takes `VITE_SITE_URL`, `VITE_AUTH_MODE` and "
        "`VITE_ENABLE_DEVELOPMENT` as build arguments rather than environment, because Vite inlines "
        "them.\n"
    )
    parts.append(
        "`deploy/start.sh` runs before the runtime in that image. It fills the compatibility "
        "listener, seed credential and control API names from their older spellings, maps every "
        "canon pair in both directions from the same table, and classifies the vault installation "
        "profile before anything writes persistent state. Its mapping block is pinned to the canon "
        "table by `runtime/src/canon/start-sh-env-mapping.test.ts`, so the two sets cannot drift. "
        "An absent name stays absent, and an empty value is never exported.\n"
    )
    parts.append(
        "Those older spellings are a second compatibility set, separate from the `OPENCLAW_` pairs and "
        "narrower: `SIDECAR_INTERNAL_SECRET`, `SIDECAR_SEED_USERNAME`, `SIDECAR_SEED_PASSWORD`, "
        "`SIDECAR_GATEWAY_URL`, `SIDECAR_PUBLIC_PORT`, `SIDECAR_INTERNAL_PORT`, "
        "`SIDECAR_GATEWAY_INTERNAL_URL`, `SIDECAR_ADMIN_API_URL`, `SIDECAR_INSTANCE_TOKEN` and "
        "`SIDECAR_ADMIN_INSTANCE_TOKEN`, each also accepted in the `Sidecar__` form and its upper-case "
        "variants. They are read in `runtime/src/gateway/player-one-auth-service.ts` and "
        "`runtime/src/vault/platform-credential-env.ts`. Nothing new should set them.\n"
    )

    parts.append("## Related\n")
    parts.append("- [Configuration](../runtime/configuration.md)")
    parts.append("- [Configuration keys](configuration.md)")
    parts.append("- [The canon: one owner per fact](../runtime/canon.md)")
    parts.append("- [Anatomy of a tenant installation](../architecture/tenant-instance.md)")
    parts.append("- [Models, providers and routing](../subsystems/models.md)")
    parts.append("- [Vault](../subsystems/vault.md)")
    parts.append("- [Voice](../subsystems/voice.md)")
    parts.append("- [Services](../services/README.md)")
    parts.append("- [Web UI architecture](../ui/README.md)")
    parts.append("- [Self-hosting](../operate/self-hosting.md)")
    parts.append("- [Health endpoints](health.md)")
    parts.append("")

    text = "\n".join(parts)
    text = re.sub(r"\n{3,}", "\n\n", text)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)

    print(f"wrote {out}", file=sys.stderr)
    print(f"canon pairs: {len(pairs)}", file=sys.stderr)
    print(f"runtime names scanned: {len(reads)}", file=sys.stderr)
    print(f"dropped by name: {len(dropped_by_name)} {sorted(dropped_by_name)}", file=sys.stderr)
    print(f"dropped by read path: {len(dropped_by_path)} {sorted(dropped_by_path)}", file=sys.stderr)
    print(f"dropped provider ids: {sorted(dropped_providers)}", file=sys.stderr)
    print(f"uncurated (blank meaning): {len(uncurated)} {sorted(uncurated)}", file=sys.stderr)
    legacy_only = sorted(
        name for name in reads
        if name.startswith("OPENCLAW_") and name not in {p[1] for p in pairs}
    )
    print(f"legacy-named with no PLAYER_ONE_ pair: {len(legacy_only)}", file=sys.stderr)
    for name in legacy_only:
        print(f"  {name}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
