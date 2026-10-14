# Environment variables

Every environment variable the runtime, the web UI build and the services read, with what it does, its default and the file that reads it. How a value gets into the process, and how it relates to the config document, is on [Configuration](../runtime/configuration.md); this page is the list that page defers to.

The lists are generated from the source tree at commit `efc7013c` by a script that collects the canon alias table, every environment read under `runtime/src`, the generated provider credential map, the channel credential registry, the UI sources, the two service configs, the Dockerfiles and the deployment compose file. Meanings are hand written from a comment or a default in the code; a cell is left blank rather than guessed. No value is printed anywhere on this page.

## Where a value comes from

Four sources fill the process environment, in this order. Nothing later overwrites something already set.

1. The process environment as the runtime was started: a container `environment` block, a systemd unit, a launchd plist, a Scheduled Task, or the shell.
2. `.env` in the working directory.
3. `.env` in the state directory. The same file is read by `readStateDirDotEnvVars` when an installer embeds variables into a service definition, which normalises the keys and drops names that are unsafe to persist.
4. `env.vars` in the config document, plus bare string keys directly under `env`. A value still holding an unresolved `${VAR}` is skipped rather than written literally.

Two further rules matter. `${VAR}` references inside string values in the config document are substituted from the process environment as the document loads, so a variable can carry a value into configuration without being stored there. And `env.shellEnv.enabled` opts into importing a fixed list of provider and channel keys from a login shell at boot; it is off unless asked for, and the list is `SHELL_ENV_EXPECTED_KEYS` in `runtime/src/config/io.ts`.

Secrets are better held in the vault than in the environment. A config value that names a secret is a `SecretRef`, and `{source: "env", id: "<NAME>"}` is one of its four sources; see [Vault](../subsystems/vault.md).

## Two spellings

A fresh install uses the `EASY_` names below. An installation created before the rename still answers to the `OPENCLAW_` spelling, and will until the compatibility window is closed by an explicit decision. The pairs are stated in one place, `runtime/src/canon/env-names.ts`, and nowhere else.

1. `readEasyEnv` returns the `EASY_` value when it has one, else the `OPENCLAW_` value.
2. `applyPlayerOneEnvAliases` runs at module evaluation in every process, suppressed only under the test runner, and fills both spellings from whichever one carries a value. It is what makes a bare read of either name work on bare metal, in a daemon unit and in a development shell, where no start script runs first.
3. `ops/deploy/start.sh` does the same mapping for containers, from the same table.
4. A read satisfied by the legacy spelling logs one `[deprecated-env]` line per name per boot. That line is how a fleet operator finds the installations still on old names.

There are 73 pairs.

| Name | Legacy alias |
| --- | --- |
| `EASY_STATE_DIR` | `OPENCLAW_STATE_DIR` |
| `EASY_CONFIG_PATH` | `OPENCLAW_CONFIG_PATH` |
| `EASY_HOME` | `OPENCLAW_HOME` |
| `EASY_CONFIG_DIR` | `OPENCLAW_CONFIG_DIR` |
| `EASY_TURN_TIMING` | `OPENCLAW_TURN_TIMING` |
| `EASY_WORKSPACE_DIR` | `OPENCLAW_WORKSPACE_DIR` |
| `EASY_GATEWAY_TOKEN` | `OPENCLAW_GATEWAY_TOKEN` |
| `EASY_PUBLIC_URL` | `OPENCLAW_PUBLIC_URL` |
| `EASY_GATEWAY_PUBLIC_URL` | `OPENCLAW_GATEWAY_PUBLIC_URL` |
| `EASY_EXTENSIONS` | `OPENCLAW_EXTENSIONS` |
| `EASY_BUNDLED_PLUGINS_DIR` | `OPENCLAW_BUNDLED_PLUGINS_DIR` |
| `EASY_UPDATE_GATE` | `OPENCLAW_UPDATE_GATE` |
| `EASY_VAULT_KEY_FILE` | `OPENCLAW_VAULT_KEY_FILE` |
| `EASY_VAULT_AUTO_INIT` | `OPENCLAW_VAULT_AUTO_INIT` |
| `EASY_BETA` | `OPENCLAW_BETA` |
| `EASY_DRY_RUN` | `OPENCLAW_DRY_RUN` |
| `EASY_GIT_DIR` | `OPENCLAW_GIT_DIR` |
| `EASY_GIT_UPDATE` | `OPENCLAW_GIT_UPDATE` |
| `EASY_GUM_VERSION` | `OPENCLAW_GUM_VERSION` |
| `EASY_INSTALL_METHOD` | `OPENCLAW_INSTALL_METHOD` |
| `EASY_INSTALL_SH_NO_RUN` | `OPENCLAW_INSTALL_SH_NO_RUN` |
| `EASY_NO_ONBOARD` | `OPENCLAW_NO_ONBOARD` |
| `EASY_NO_PROMPT` | `OPENCLAW_NO_PROMPT` |
| `EASY_NPM_LOGLEVEL` | `OPENCLAW_NPM_LOGLEVEL` |
| `EASY_PROFILE` | `OPENCLAW_PROFILE` |
| `EASY_TAGLINE_INDEX` | `OPENCLAW_TAGLINE_INDEX` |
| `EASY_VERBOSE` | `OPENCLAW_VERBOSE` |
| `EASY_VERIFY_INSTALL` | `OPENCLAW_VERIFY_INSTALL` |
| `EASY_VERSION` | `OPENCLAW_VERSION` |
| `EASY_ALLOW_INSECURE_PRIVATE_WS` | `OPENCLAW_ALLOW_INSECURE_PRIVATE_WS` |
| `EASY_BRIDGE_PORT` | `OPENCLAW_BRIDGE_PORT` |
| `EASY_DOCKER_SOCKET` | `OPENCLAW_DOCKER_SOCKET` |
| `EASY_EXTRA_MOUNTS` | `OPENCLAW_EXTRA_MOUNTS` |
| `EASY_HOME_VOLUME` | `OPENCLAW_HOME_VOLUME` |
| `EASY_IMAGE` | `OPENCLAW_IMAGE` |
| `EASY_SANDBOX` | `OPENCLAW_SANDBOX` |
| `EASY_TZ` | `OPENCLAW_TZ` |
| `EASY_DOCKER_APT_PACKAGES` | `OPENCLAW_DOCKER_APT_PACKAGES` |
| `EASY_DOCKER_APT_UPGRADE` | `OPENCLAW_DOCKER_APT_UPGRADE` |
| `EASY_DOCKER_GPG_FINGERPRINT` | `OPENCLAW_DOCKER_GPG_FINGERPRINT` |
| `EASY_INSTALL_BROWSER` | `OPENCLAW_INSTALL_BROWSER` |
| `EASY_INSTALL_DOCKER_CLI` | `OPENCLAW_INSTALL_DOCKER_CLI` |
| `EASY_NODE_BOOKWORM_DIGEST` | `OPENCLAW_NODE_BOOKWORM_DIGEST` |
| `EASY_NODE_BOOKWORM_IMAGE` | `OPENCLAW_NODE_BOOKWORM_IMAGE` |
| `EASY_NODE_BOOKWORM_SLIM_DIGEST` | `OPENCLAW_NODE_BOOKWORM_SLIM_DIGEST` |
| `EASY_NODE_BOOKWORM_SLIM_IMAGE` | `OPENCLAW_NODE_BOOKWORM_SLIM_IMAGE` |
| `EASY_VARIANT` | `OPENCLAW_VARIANT` |
| `EASY_NAMESPACE` | `OPENCLAW_NAMESPACE` |
| `EASY_NO_RESPAWN` | `OPENCLAW_NO_RESPAWN` |
| `EASY_SUPERVISED` | `OPENCLAW_SUPERVISED` |
| `EASY_CHAT_HISTORY_PERF` | `OPENCLAW_CHAT_HISTORY_PERF` |
| `EASY_CONFIG_RECOVERY` | `OPENCLAW_CONFIG_RECOVERY` |
| `EASY_DEBUG_INGRESS_TIMING` | `OPENCLAW_DEBUG_INGRESS_TIMING` |
| `EASY_LAUNCHD_LABEL` | `OPENCLAW_LAUNCHD_LABEL` |
| `EASY_LOG_LEVEL` | `OPENCLAW_LOG_LEVEL` |
| `EASY_RESTART_AT` | `OPENCLAW_RESTART_AT` |
| `EASY_SERVICE_KIND` | `OPENCLAW_SERVICE_KIND` |
| `EASY_SERVICE_MARKER` | `OPENCLAW_SERVICE_MARKER` |
| `EASY_SERVICE_VERSION` | `OPENCLAW_SERVICE_VERSION` |
| `EASY_SYSTEMD_UNIT` | `OPENCLAW_SYSTEMD_UNIT` |
| `EASY_VAULT_ALLOW_LOOPBACK_ORIGINS` | `OPENCLAW_VAULT_ALLOW_LOOPBACK_ORIGINS` |
| `EASY_WINDOWS_TASK_NAME` | `OPENCLAW_WINDOWS_TASK_NAME` |
| `EASY_LIVE_GEMINI_KEY` | `OPENCLAW_LIVE_GEMINI_KEY` |
| `EASY_LIVE_OPENAI_KEY` | `OPENCLAW_LIVE_OPENAI_KEY` |
| `EASY_LOAD_SHELL_ENV` | `OPENCLAW_LOAD_SHELL_ENV` |
| `EASY_SHELL_ENV_TIMEOUT_MS` | `OPENCLAW_SHELL_ENV_TIMEOUT_MS` |
| `EASY_TWITCH_ACCESS_TOKEN` | `OPENCLAW_TWITCH_ACCESS_TOKEN` |
| `EASY_CRON_JOB_ID` | `OPENCLAW_CRON_JOB_ID` |
| `EASY_SKIP_CRON` | `OPENCLAW_SKIP_CRON` |
| `EASY_TMUX_SOCKET_DIR` | `OPENCLAW_TMUX_SOCKET_DIR` |
| `EASY_VAULT_KEY` | `OPENCLAW_VAULT_KEY` |
| `EASY_VAULT_KEY_ID` | `OPENCLAW_VAULT_KEY_ID` |
| `EASY_VAULT_ALLOW_ENV_KEY` | `OPENCLAW_VAULT_ALLOW_ENV_KEY` |

Three of them are read by the path resolver itself, so they work on any layout with no boot script involved: `PLAYER_ONE_STATE_DIR`, `PLAYER_ONE_CONFIG_PATH` and `PLAYER_ONE_HOME`.

## Runtime

Read by the runtime process, unless the row says otherwise. A blank meaning is a variable the code carries no statement of intent for.

### Paths and roots

Where the installation keeps its files. Everything else resolves from these, through the resolvers in `runtime/src/canon/paths.ts`.

| Name | Legacy alias | Meaning | Default | Read in |
| --- | --- | --- | --- | --- |
| `AGENCY_BUNDLED_TEMPLATES_DIR` |  | Override for the bundled agent template directory. | the directory beside the installed runtime | `runtime/src/agents/template-registry.ts` |
| `EASY_BUNDLED_PLUGINS_DIR` | `OPENCLAW_BUNDLED_PLUGINS_DIR` | Directory the bundled extensions are loaded from. | the directory beside the installed runtime | `runtime/src/plugins/bundled-dir.ts` |
| `EASY_CONFIG_DIR` | `OPENCLAW_CONFIG_DIR` | Config directory pin used by the Docker self-host flow. The runtime no longer reads it: its one reader, the name-alias migration, was retired in the rename to Player One. |  | (none) |
| `EASY_CONFIG_PATH` | `OPENCLAW_CONFIG_PATH` | Live config file. Overrides the file the runtime loads and writes. | `<stateDir>/easy.json` | `runtime/src/canon/config-path.ts` |
| `EASY_HOME` | `OPENCLAW_HOME` | Effective home the config home hangs off. | `HOME` | `runtime/src/infra/home-dir.ts` |
| `EASY_STATE_DIR` | `OPENCLAW_STATE_DIR` | State directory: the live config file, per-agent state, credentials, logs and the databases. | the first historical state directory that exists, else `~/.easy` | `runtime/src/canon/config-path.ts` |
| `PLAYER_ONE_TOOLS` |  | Tool tree the agent installs language toolchains into. The container image sets it and points every package manager at it. | `<stateDir>/tools` | `runtime/src/agents/prompt/builder-hook.ts` |
| `EASY_VAULT_KEY_FILE` | `OPENCLAW_VAULT_KEY_FILE` | Vault keyring file. | under the state directory | `runtime/src/infra/backup-create.ts` |
| `EASY_WORKSPACE_DIR` | `OPENCLAW_WORKSPACE_DIR` | Agent workspaces root, honoured by the skills catalogue wiring. | `<configHome>/workspaces` | `runtime/src/agents/skills/catalog/wiring.ts` |
| `FOLD_WORKSPACE_PREFIX` |  | Mount point under which the search service sees the same workspace tree. Paths crossing that boundary are translated through it. | no translation | `runtime/src/canon/paths.ts` |
| `PLAYER_ONE_AGENT_DIR` |  | Per-agent directory override. | `<stateDir>/agents/<id>` | `runtime/src/agents/agent-paths.ts` |
| `PLAYER_ONE_BUNDLED_HOOKS_DIR` |  | Override for the shipped hooks directory. | the directory beside the installed runtime | `runtime/src/hooks/bundled-dir.ts` |
| `PLAYER_ONE_BUNDLED_PLUGIN_ROOT` |  | Root the container bootstrap resolves bundled plugin paths against. | `/app` | `runtime/src/config/container-bootstrap.ts` |
| `PLAYER_ONE_BUNDLED_SKILLS_DIR` |  | Override for the shipped skills directory. | the directory beside the installed runtime | `runtime/src/agents/skills/bundled-dir.ts` |
| `PLAYER_ONE_CLI_PATH` |  | Path to the runtime's own CLI, used when it re-invokes itself. | resolved from the install | `runtime/src/gateway/server-discovery.ts` |
| `PLAYER_ONE_MPM_CATALOG_PATHS` |  | Older spelling of `PLAYER_ONE_PLUGIN_CATALOG_PATHS`, read after it. |  | `runtime/src/channels/plugins/catalog.ts` |
| `PLAYER_ONE_NIX_MODE` |  | Treat the install as a Nix store install, whose program directory is read-only. | off | `runtime/src/config/paths.ts` |
| `PLAYER_ONE_OAUTH_DIR` |  | OAuth credential directory. Split from the credentials directory so a managed deployment can mount them separately. | `<stateDir>/credentials` | `runtime/src/config/paths.ts` |
| `PLAYER_ONE_PLUGIN_CATALOG_PATHS` |  | Extra paths searched for the channel plugin catalogue. |  | `runtime/src/channels/plugins/catalog.ts` |
| `PLAYER_ONE_PLUGIN_ROOT` |  | Override for the plugin root a plugin resolves sibling files against. |  | `runtime/src/channels/flow-conversation-locks.ts` |
| `PLAYER_ONE_TTS_PREFS` |  | Path to the spoken-reply preferences file. | under the state directory | `runtime/src/tts/tts.ts` |
| `PI_CODING_AGENT_DIR` |  | Older spelling of the per-agent directory override, read as a fallback. |  | `runtime/src/agents/agent-paths.ts` |
| `WORKSPACE_BASE_PATH` |  | Workspace base the orchestration layer scans and the Fold path translation strips. | the conventional workspaces root | `runtime/src/canon/paths.ts` |

### The listener and platform integration

The runtime's own network surface, and the addresses it reports to clients.

| Name | Legacy alias | Meaning | Default | Read in |
| --- | --- | --- | --- | --- |
| `PLAYER_ONE_ADMIN_API_URL` |  | Control API a managed installation registers with. Unset on a self-hosted install. |  | `runtime/src/platform/player-one-admin/client.ts` |
| `PLAYER_ONE_ADMIN_INSTANCE_TOKEN` |  | Token for that control API. Unset on a self-hosted install. |  | `runtime/src/platform/player-one-admin/client.ts` |
| `EASY_ALLOW_INSECURE_PRIVATE_WS` | `OPENCLAW_ALLOW_INSECURE_PRIVATE_WS` | Permit an unencrypted WebSocket to a private address. Off unless set to `1`. | off | `runtime/src/gateway/call.ts` |
| `EASY_BRIDGE_PORT` | `OPENCLAW_BRIDGE_PORT` | Port of the internal bridge listener in the Docker self-host layout. |  | install and container scripts |
| `PLAYER_ONE_COMPAT_INTERNAL_HOST` |  | Bind host for the internal compatibility listener. |  | `runtime/src/gateway/server-runtime-state.ts` |
| `PLAYER_ONE_COMPAT_INTERNAL_PORT` |  | Port of the internal compatibility HTTP listener. | `8081` | `runtime/src/platform/player-one-admin/compat-http.ts` |
| `PLAYER_ONE_COMPAT_PUBLIC_HOST` |  | Bind host for that listener. |  | `runtime/src/gateway/server-runtime-state.ts` |
| `PLAYER_ONE_COMPAT_PUBLIC_PORT` |  | Port of the public compatibility HTTP listener. | `8080` | `runtime/src/gateway/server-runtime-state.ts` |
| `PLAYER_ONE_GATEWAY_PASSWORD` |  | Listener password, recognised as a platform credential name. |  | `runtime/src/vault/platform-credential-env.ts` |
| `EASY_GATEWAY_PUBLIC_URL` | `OPENCLAW_GATEWAY_PUBLIC_URL` | Public URL of the runtime listener, where it differs from the installation URL. |  | `runtime/src/config/container-bootstrap.ts` |
| `EASY_GATEWAY_TOKEN` | `OPENCLAW_GATEWAY_TOKEN` | Shared token clients present to the runtime listener. |  | `runtime/src/gateway/server-runtime-config.ts` |
| `PLAYER_ONE_GATEWAY_URL` |  | Listener URL the compatibility auth service hands to the browser. Set explicitly empty to make the UI use the same-origin `/ws` endpoint. When unset it is derived from the public URL names. | `http://localhost:18789` | `runtime/src/gateway/player-one-auth-service.ts` |
| `PLAYER_ONE_INTERNAL_SECRET_HEADER` |  | Header the internal compatibility listener expects the shared secret in. | the built-in header | `runtime/src/gateway/server-runtime-state.ts` |
| `PLAYER_ONE_INTERNAL_SECRET` |  | Shared secret the internal compatibility listener requires. |  | `runtime/src/platform/player-one-admin/compat-http.ts` |
| `EASY_PUBLIC_URL` | `OPENCLAW_PUBLIC_URL` | Public URL of the installation. Features that mint public URLs report unavailable without it. |  | `runtime/src/gateway/webhook-create.ts` |
| `PLAYER_ONE_SEED_PASSWORD` |  | Seed account password for the same flow. |  | `runtime/src/gateway/player-one-auth-service.ts` |
| `PLAYER_ONE_SEED_USERNAME` |  | Seed account user name for the managed login flow. Without both seed names that flow has no account to create. | `admin` in the reference deployment | `runtime/src/gateway/player-one-auth-service.ts` |
| `PLAYER_ONE_DISABLE_BONJOUR` |  | Disable mDNS service advertisement on the local network. | advertisement on | `runtime/src/infra/bonjour.ts` |
| `PLAYER_ONE_GATEWAY_PASSWORD` |  | Password for the terminal client when the listener is in password mode. |  | `runtime/src/commands/configure.wizard.ts` |
| `PLAYER_ONE_GATEWAY_PORT` |  | Listener port used when writing a service definition. | the configured port | `runtime/src/cli/profile.ts` |
| `OPENCLAW_GATEWAY_URL` |  | Public origin of the installation, used for outbound calls back to the runtime and as a fallback public URL. Deliberately not paired with `EASY_GATEWAY_URL`, which names a different address; pairing them would let an internal address become the public one. |  | `runtime/src/gateway/call.ts` |
| `PLAYER_ONE_GATEWAY_WS_COMPRESSION_THRESHOLD` |  | Message size above which compression is applied. | the built-in threshold | `runtime/src/gateway/ws-compression.ts` |
| `PLAYER_ONE_GATEWAY_WS_COMPRESSION` |  | WebSocket compression mode: `off`, `deflate` or `deflate-max`. | from config | `runtime/src/gateway/ws-compression.ts` |
| `PLAYER_ONE_HANDSHAKE_TIMEOUT_MS` |  | Connection handshake timeout in milliseconds. | the built-in timeout | `runtime/src/gateway/server-constants.ts` |
| `PLAYER_ONE_MDNS_HOSTNAME` |  | Host name advertised over mDNS. | `openclaw` | `runtime/src/infra/bonjour.ts` |
| `PLAYER_ONE_SSH_PORT` |  | SSH port advertised alongside the runtime in discovery records. |  | `runtime/src/gateway/server-discovery-runtime.ts` |
| `PLAYER_ONE_TAILNET_DNS` |  | Tailnet DNS name used for discovery. | detected | `runtime/src/gateway/server-discovery.ts` |
| `PLAYER_ONE_WIDE_AREA_DOMAIN` |  | Wide-area DNS domain for discovery records. | from config | `runtime/src/infra/widearea-dns.ts` |
| `SIDECAR_INTERNAL_SECRET` |  | Older spelling of the internal compatibility secret, read as a fallback. |  | `runtime/src/platform/player-one-admin/compat-http.ts` |

### Deployment, supervision and updates

How the process is started, restarted and upgraded.

| Name | Legacy alias | Meaning | Default | Read in |
| --- | --- | --- | --- | --- |
| `EASY_CONFIG_RECOVERY` | `OPENCLAW_CONFIG_RECOVERY` | Config recovery mode used when the config file will not parse at boot. |  | `runtime/src/config/io-recovery.ts` |
| `EASY_GIT_DIR` | `OPENCLAW_GIT_DIR` | Checkout the update command pulls from when the install is a git working tree. |  | `runtime/src/cli/update-cli/shared.ts` |
| `EASY_LAUNCHD_LABEL` | `OPENCLAW_LAUNCHD_LABEL` | launchd job label to restart on update. | derived from the install | `runtime/src/infra/restart.ts` |
| `EASY_NO_RESPAWN` | `OPENCLAW_NO_RESPAWN` | Never re-exec the process. A unit that hands restarts to systemd sets this. | off | `runtime/src/entry.respawn.ts` |
| `EASY_PROFILE` | `OPENCLAW_PROFILE` | Named install profile. Selects a profile-scoped state layout and appears in the service definition. | `default` | `runtime/src/daemon/systemd.ts` |
| `EASY_RESTART_AT` | `OPENCLAW_RESTART_AT` | Timestamp a restart request stamps into `env.vars`, read back after the restart. |  | `runtime/src/gateway/server-methods/system.ts` |
| `EASY_SERVICE_KIND` | `OPENCLAW_SERVICE_KIND` | What kind of service this process is. `gateway` makes credential resolution prefer the config file over the environment. | environment first | `runtime/src/gateway/credentials.ts` |
| `EASY_SERVICE_MARKER` | `OPENCLAW_SERVICE_MARKER` | Marker the installer writes so the process can recognise the service definition that started it. |  | `runtime/src/infra/supervisor-markers.ts` |
| `EASY_SERVICE_VERSION` | `OPENCLAW_SERVICE_VERSION` | Version stamp the installer persists into the service definition, reported by the runtime. | the package version | `runtime/src/version.ts` |
| `EASY_SUPERVISED` | `OPENCLAW_SUPERVISED` | Declares that a supervisor owns the process lifecycle, so the runtime does not manage its own restarts. Implied inside Kubernetes. | off | `runtime/src/cli/gateway-cli/run-loop.ts` |
| `EASY_SYSTEMD_UNIT` | `OPENCLAW_SYSTEMD_UNIT` | Name of the systemd unit to restart on update. | derived from the install | `runtime/src/infra/restart.ts` |
| `EASY_UPDATE_GATE` | `OPENCLAW_UPDATE_GATE` | Update gate override. `off`, `skip`, `disabled`, `false` or `0` disables the gate; it takes effect on container recreation, not restart. | the gate is on | `runtime/src/update-gate/db.ts` |
| `EASY_VERSION` | `OPENCLAW_VERSION` | Requested version for the install script, and a version stamp the runtime reports. |  | `runtime/src/version.ts` |
| `EASY_WINDOWS_TASK_NAME` | `OPENCLAW_WINDOWS_TASK_NAME` | Scheduled Task name to restart on update. | derived from the install | `runtime/src/daemon/schtasks.ts` |
| `PLAYER_ONE_AGENT_FILES` |  | Switches agents back to living inside the config document instead of per-agent files. An emergency override. | per-agent files | `runtime/src/config/agent-files.ts` |
| `PLAYER_ONE_ALLOW_MULTI_GATEWAY` |  | Allow a second runtime process to hold the same state directory. The lock exists because two writers corrupt state. | off | `runtime/src/infra/gateway-lock.ts` |
| `PLAYER_ONE_AUTH_SINGLE_STORE` |  | Keep every agent's provider auth in one store instead of per-agent stores. | off | `runtime/src/agents/auth-profiles/paths.ts` |
| `PLAYER_ONE_AUTH_STORE_READONLY` |  | Open the provider auth store read only, so a short-lived process cannot rewrite it. | off | `runtime/src/entry.ts` |
| `PLAYER_ONE_BUNDLED_VERSION` |  | Version of the bundled extension set, reported beside the runtime version. |  | `runtime/src/version.ts` |
| `OPENCLAW_CLI` |  | Marker set on the environment of a command the runtime runs, so a nested invocation can tell where it came from. |  | `runtime/src/infra/easy-exec-env.ts` |
| `PLAYER_ONE_LOG_PREFIX` |  | Prefix for the launchd log file names. | `gateway` | `runtime/src/daemon/launchd.ts` |
| `PLAYER_ONE_NODE_EXTRA_CA_CERTS_READY` |  | Marker that the boot re-exec has already applied `NODE_EXTRA_CA_CERTS`. |  | `runtime/src/entry.respawn.ts` |
| `PLAYER_ONE_NODE_OPTIONS_READY` |  | Marker that the boot re-exec has already applied `NODE_OPTIONS`. |  | `runtime/src/entry.respawn.ts` |
| `PLAYER_ONE_TASK_SCRIPT_NAME` |  | File name of that script. | `gateway.cmd` | `runtime/src/daemon/schtasks.ts` |
| `PLAYER_ONE_TASK_SCRIPT` |  | Path to the script a Windows Scheduled Task runs. | written by the installer | `runtime/src/daemon/schtasks.ts` |
| `PLAYER_ONE_UPDATE_PACKAGE_SPEC` |  | Package specifier the global self-update installs. | the published package | `runtime/src/infra/update-global.ts` |

### Behaviour and limits

Runtime behaviour that is not expressed in the config document. Most of these exist for tuning a live installation without a deploy.

| Name | Legacy alias | Meaning | Default | Read in |
| --- | --- | --- | --- | --- |
| `AWS_DEFAULT_REGION` |  | Fallback region for the same discovery. | `us-east-1` | `runtime/src/agents/models-config.providers.ts` |
| `AWS_REGION` |  | Region used when discovering models on the `amazon-bedrock` provider. | `us-east-1` | `runtime/src/agents/models-config.providers.ts` |
| `CHOKIDAR_INTERVAL` |  |  |  | `runtime/src/node_modules/.cache/jiti/chokidar-index.0de6e4ee.cjs` |
| `CHOKIDAR_USEPOLLING` |  |  |  | `runtime/src/node_modules/.cache/jiti/chokidar-index.0de6e4ee.cjs` |
| `CHUTES_OAUTH_REDIRECT_URI` |  |  | `http://127.0.0.1:1456/oauth-callback` | `runtime/src/node_modules/.cache/jiti/chutes-index.95dd258c.cjs` |
| `CHUTES_OAUTH_SCOPES` |  |  | `openid profile chutes:invoke` | `runtime/src/node_modules/.cache/jiti/chutes-index.95dd258c.cjs` |
| `CI_NAME` |  |  |  | `runtime/src/node_modules/.cache/jiti/supports-color-index.5f9f5d00.cjs` |
| `CLAWDHUB_CONFIG_PATH` |  | Misspelled skill hub configuration path kept for older CLI builds. |  | `runtime/src/infra/clawhub.ts` |
| `CLAWHUB_CONFIG_PATH` |  | Path to the skill hub CLI configuration. |  | `runtime/src/infra/clawhub.ts` |
| `CLAWHUB_URL` |  | Skill hub endpoint. | the public hub | `runtime/src/infra/clawhub.ts` |
| `COLUMNS` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-terminal.69b6a49a.cjs` |
| `PLAYER_ONE_BOOT_CONCURRENCY` |  | How many boot tasks run at once. | `2` | `runtime/src/infra/boot-profiler.ts` |
| `PLAYER_ONE_MODEL_CATALOGUE_REFRESH` |  | Set to `off`, `0`, `false` or `no` to stop the background refresh of the signed model catalogue, which otherwise checks for a newer revision at boot and every 30 minutes. Under the test runner it is off unless set to `on` or `1`. | on | `runtime/src/catalog/catalogue-refresh.ts` |
| `EASY_CRON_JOB_ID` | `OPENCLAW_CRON_JOB_ID` | Id of the scheduled job in the environment of the command it runs, so a job can disable itself. |  | `runtime/src/agents/bash-tools.exec.ts` |
| `EASY_DOCKER_SOCKET` | `OPENCLAW_DOCKER_SOCKET` | Docker socket path mounted into the container. |  | install and container scripts |
| `EASY_EXTENSIONS` | `OPENCLAW_EXTENSIONS` | Extensions baked into the image at build time. | the bundled set | `Dockerfile` |
| `EASY_EXTRA_MOUNTS` | `OPENCLAW_EXTRA_MOUNTS` | Extra bind mounts for the Docker self-host layout. |  | install and container scripts |
| `EASY_HOME_VOLUME` | `OPENCLAW_HOME_VOLUME` | Named volume backing the container home directory. |  | install and container scripts |
| `EASY_IMAGE` | `OPENCLAW_IMAGE` | Image the Docker self-host scripts run. |  | install and container scripts |
| `EASY_LOAD_SHELL_ENV` | `OPENCLAW_LOAD_SHELL_ENV` | Import missing provider keys from a login shell at boot. | off | `runtime/src/infra/shell-env.ts` |
| `EASY_NAMESPACE` | `OPENCLAW_NAMESPACE` | Namespace the example Kubernetes manifests deploy into. | `openclaw` | install and container scripts |
| `PLAYER_ONE_PI_DEFER_MODEL_RUNTIME_BOOTSTRAP` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-pi-model-discovery-5fHz640Q.c1d83e21.cjs` |
| `EASY_SANDBOX` | `OPENCLAW_SANDBOX` | Sandbox mode for the Docker self-host layout. |  | install and container scripts |
| `EASY_SHELL_ENV_TIMEOUT_MS` | `OPENCLAW_SHELL_ENV_TIMEOUT_MS` | Timeout for that login-shell import. | `15000` | `runtime/src/infra/shell-env.ts` |
| `EASY_SKIP_CRON` | `OPENCLAW_SKIP_CRON` | Do not start the scheduler. Scheduled jobs and watchers stay registered and do not run. | the scheduler runs | `runtime/src/gateway/server-cron.ts` |
| `PLAYER_ONE_SOFFICE_PATH` |  | LibreOffice binary used to render document previews. | `soffice` on PATH | `runtime/src/workspaces/pptx-preview.ts` |
| `EASY_TMUX_SOCKET_DIR` | `OPENCLAW_TMUX_SOCKET_DIR` | Socket directory shipped skills use for their terminal sessions. |  | the shipped skills that open terminal sessions |
| `EASY_TZ` | `OPENCLAW_TZ` | Container timezone in the Docker self-host layout. | the image default | install and container scripts |
| `EASY_VAULT_ALLOW_LOOPBACK_ORIGINS` | `OPENCLAW_VAULT_ALLOW_LOOPBACK_ORIGINS` | Allow loopback origins to call the vault HTTP surface. | off | `runtime/src/vault/cors.ts` |
| `EASY_VAULT_AUTO_INIT` | `OPENCLAW_VAULT_AUTO_INIT` | Set to `0` to stop the vault initialising its keyring on first boot. | auto init on | install and container scripts |
| `PLAYER_ONE_VAULT_INSTALLATION_PROFILE` |  | Vault installation profile: `legacy-compatible` or `vault-native`. | the recorded profile | `runtime/src/vault/installation-profile.ts` |
| `EDITOR` |  |  |  | `runtime/src/node_modules/.cache/jiti/core-settings-manager.e43c25fb.cjs` |
| `FIRECRAWL_BASE_URL` |  | Base URL for a self-hosted `firecrawl` endpoint. | the hosted service | `runtime/src/node_modules/.cache/jiti/dist-pi-embedded-DUcQNGtQ.1273dc36.cjs` |
| `FLOWDOWN_AGENT_DEVICE_IDENTITY_PATH` |  |  |  | `runtime/src/node_modules/.cache/jiti/infra-legacy-loopback-device-migration.ab23739d.cjs` |
| `GCLOUD_PROJECT` |  | Google Cloud project for cloud-hosted model access. |  | `runtime/src/agents/model-auth-env.ts` |
| `GHOSTTY_RESOURCES_DIR` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-terminal-image.69e85525.cjs` |
| `GIT_COMMIT` |  | Build commit reported by the runtime. | stamped at build | `runtime/src/infra/git-commit.ts` |
| `GIT_SHA` |  | Alternative spelling of the build commit. | stamped at build | `runtime/src/infra/git-commit.ts` |
| `GOOGLE_APPLICATION_CREDENTIALS` |  | Service account credentials file for cloud-hosted model access. |  | `runtime/src/agents/model-auth-env.ts` |
| `GOOGLE_CLOUD_LOCATION` |  | Google Cloud location for cloud-hosted model access. |  | `runtime/src/agents/model-auth-env.ts` |
| `GOOGLE_CLOUD_PROJECT_ID` |  |  |  | `runtime/src/node_modules/.cache/jiti/google-oauth.project.e5b1ecac.cjs` |
| `GOOGLE_CLOUD_PROJECT` |  | Google Cloud project for cloud-hosted model access. |  | `runtime/src/agents/model-auth-env.ts` |
| `HELP_URL` |  | Documentation URL the in-app help points at. | the built-in URL | `runtime/src/platform/site-settings.ts` |
| `HF_HOME` |  |  |  | `runtime/src/node_modules/.cache/jiti/llama-huggingface.cf0aeb1f.cjs` |
| `HF_TOKEN_PATH` |  |  |  | `runtime/src/node_modules/.cache/jiti/llama-huggingface.cf0aeb1f.cjs` |
| `ITERM_SESSION_ID` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-terminal-image.69e85525.cjs` |
| `KITTY_WINDOW_ID` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-terminal-image.69e85525.cjs` |
| `LARGE_UPLOAD_THRESHOLD_BYTES` |  | Size above which an upload is tracked as a large upload. | the built-in threshold | `runtime/src/workspaces/large-upload-tracker.ts` |
| `LINES` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-terminal.69b6a49a.cjs` |
| `LLAMA_BASE_URL` |  |  |  | `runtime/src/node_modules/.cache/jiti/llama-provider.b2508c88.cjs` |
| `MOSH_CONNECTION` |  |  |  | `runtime/src/node_modules/.cache/jiti/utils-clipboard.c6762fb7.cjs` |
| `OPENAI_TTS_BASE_URL` |  | Base URL for an OpenAI-compatible speech endpoint. | the provider default | `runtime/src/node_modules/.cache/jiti/dist-pi-embedded-DUcQNGtQ.1273dc36.cjs` |
| `PLAYER_ONE_ALLOW_CRITICAL_PLUGIN_FAILURE` |  | Continue booting when a plugin marked critical fails to load. | boot stops | `runtime/src/plugins/loader.ts` |
| `PLAYER_ONE_ALLOW_INSECURE_PRIVATE_WS` |  |  |  | `runtime/src/node_modules/.cache/jiti/gateway-call.ed1da759.cjs` |
| `PLAYER_ONE_ALLOW_PROJECT_LOCAL_BIN` |  | Allow a project-local binary directory onto the agent's PATH. Off because a repository could then ship an executable the agent runs. | off | `runtime/src/infra/path-env.ts` |
| `PLAYER_ONE_BASH_PENDING_MAX_OUTPUT_CHARS` |  | Cap on the output a background command keeps pending, clamped between 1000 and 200000. | `30000` | `runtime/src/agents/bash-tools.exec-runtime.ts` |
| `PLAYER_ONE_BOOTSTRAP_SNAPSHOT_TTL_MS` |  | Lifetime of the cached agent bootstrap snapshot. | the built-in window | `runtime/src/agents/bootstrap-cache.ts` |
| `PLAYER_ONE_BROWSER_CDP_SOURCE_RANGE` |  | Source address range allowed to reach a sandboxed browser's debug port. |  | `runtime/src/agents/sandbox/browser.ts` |
| `PLAYER_ONE_BROWSER_CONTROL_MODULE` |  | Module the browser control server is loaded from. | the bundled module | `runtime/src/gateway/server-browser.ts` |
| `PLAYER_ONE_BROWSER_NOVNC_PASSWORD` |  | Password for the sandboxed browser's viewer. Generated per session when unset. | generated | `runtime/src/agents/sandbox/novnc-auth.ts` |
| `PLAYER_ONE_BUNDLED_PLUGINS_DIR` |  |  |  | `runtime/src/node_modules/.cache/jiti/plugins-bundled-dir.1623e953.cjs` |
| `PLAYER_ONE_CATALOG_RESET_DEBOUNCE_MS` |  | Debounce before the model catalogue is rebuilt after a config change. | `1000` | `runtime/src/gateway/server-reload-handlers.ts` |
| `PLAYER_ONE_CLAWHUB_CONFIG_PATH` |  | Skill hub configuration path, prefixed spelling. |  | `runtime/src/infra/clawhub.ts` |
| `PLAYER_ONE_CLAWHUB_URL` |  | Skill hub endpoint, prefixed spelling. | the public hub | `runtime/src/infra/clawhub.ts` |
| `PLAYER_ONE_CONFIG_CACHE_MS` |  | How long a parsed config document is cached in process. `0` disables the cache. | the built-in window | `runtime/src/config/io.ts` |
| `PLAYER_ONE_CONFIG_PATH` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-pi-embedded-DUcQNGtQ.1273dc36.cjs` |
| `PLAYER_ONE_CONFIG_RECOVERY` |  |  |  | `runtime/src/node_modules/.cache/jiti/config-io-recovery.7e2bacb9.mjs` |
| `PLAYER_ONE_DEBUG_INGRESS_TIMING` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-pi-embedded-DUcQNGtQ.1273dc36.cjs` |
| `PLAYER_ONE_DEBUG_TELEGRAM_ACCOUNTS` |  |  |  | `runtime/src/node_modules/.cache/jiti/src-accounts.cdd223d4.cjs` |
| `PLAYER_ONE_DEBUG_TELEGRAM_INGRESS` |  |  |  | `runtime/src/node_modules/.cache/jiti/src-bot-message.6d0cb6f3.cjs` |
| `PLAYER_ONE_DEFER_SHELL_ENV_FALLBACK` |  | Defer the login-shell import until after boot. | off | `runtime/src/infra/shell-env.ts` |
| `PLAYER_ONE_DEV_RATELIMIT_MODELS` |  | Comma separated model ids forced to report a rate limit, for exercising fallback. |  | `runtime/src/agents/model-fallback.ts` |
| `PLAYER_ONE_DISABLE_BOOT_CONFIG_SANITIZE` |  | Refuse the degraded boot that drops the config paths which fail validation, and fail instead. | sanitising boot allowed | `runtime/src/config/io.ts` |
| `PLAYER_ONE_DISABLE_CONFIG_CACHE` |  | Disable the parsed-config cache outright. | cache on | `runtime/src/config/io.ts` |
| `PLAYER_ONE_DISABLE_LAZY_SUBCOMMANDS` |  | Register every CLI subcommand at startup instead of on demand. | lazy | `runtime/src/cli/program/register.subclis.ts` |
| `PLAYER_ONE_DISABLE_PLUGIN_DISCOVERY_CACHE` |  | Disable the plugin discovery cache. | cache on | `runtime/src/plugins/discovery.ts` |
| `PLAYER_ONE_DISABLE_PLUGIN_MANIFEST_CACHE` |  | Disable the plugin manifest cache. | cache on | `runtime/src/plugins/manifest-registry.ts` |
| `PLAYER_ONE_DISABLE_ROUTE_FIRST` |  | Disable the fast CLI route that skips full program construction. | fast route on | `runtime/src/cli/route.ts` |
| `PLAYER_ONE_DOMAIN_EVENT_CAP` |  | Row cap on the domain event store. | the built-in cap | `runtime/src/infra/domain-events/store.ts` |
| `PLAYER_ONE_FALLBACK_CANDIDATE_TIMEOUT_MS` |  | Time a fallback model candidate is given before the next is tried. Opt in. | `0`, disabled | `runtime/src/agents/model-fallback.ts` |
| `PLAYER_ONE_GATEWAY_PUBLIC_URL` |  |  |  | `runtime/src/node_modules/.cache/jiti/browser-human-login.7b228a06.cjs` |
| `PLAYER_ONE_GATEWAY_TOKEN` |  |  |  | `runtime/src/node_modules/.cache/jiti/device-pair-index.d2509c5d.cjs` |
| `PLAYER_ONE_HIDE_BANNER` |  | Hide the CLI banner. | shown | `runtime/src/cli/program/preaction.ts` |
| `PLAYER_ONE_HIDE_PERSISTENCE_NOTE` |  | Remove the persistence note from the system prompt. | the note is included | `runtime/src/agents/prompt/builder-hook.ts` |
| `PLAYER_ONE_HIDE_PROMPT_CATALOGUES` |  | Remove the tool and skill catalogues from the system prompt. | catalogues included | `runtime/src/agents/prompt-config/config.ts` |
| `PLAYER_ONE_HOME` |  |  |  | `runtime/src/node_modules/.cache/jiti/src-utils.36120a35.cjs` |
| `PLAYER_ONE_IMAGE_BACKEND` |  | Image processing backend. `sips` selects the macOS system tool. | the bundled backend | `runtime/src/media/image-ops.ts` |
| `PLAYER_ONE_LAUNCHD_LABEL` |  |  |  | `runtime/src/node_modules/.cache/jiti/infra-restart.22113d3d.cjs` |
| `PLAYER_ONE_LOAD_SHELL_ENV` |  |  |  | `runtime/src/node_modules/.cache/jiti/infra-shell-env.33a592b0.cjs` |
| `PLAYER_ONE_LOG_LEVEL` |  |  |  | `runtime/src/node_modules/.cache/jiti/logging-env-log-level.46160bbc.cjs` |
| `PLAYER_ONE_NODE_EXEC_FALLBACK` |  | Set to `0` to refuse the local fallback when no node answers. | fallback allowed | `runtime/src/node-host/invoke.ts` |
| `PLAYER_ONE_NODE_EXEC_HOST` |  | Force node-host command execution onto the app node. | the runtime decides | `runtime/src/node-host/invoke.ts` |
| `PLAYER_ONE_PATH_BOOTSTRAPPED` |  | Marker that PATH bootstrapping has already run in this process tree. |  | `runtime/src/infra/path-env.ts` |
| `PLAYER_ONE_PINNED_WRITE_PYTHON` |  | Python interpreter used by the pinned-write helper. | the system interpreter | `runtime/src/infra/fs-pinned-write-helper.ts` |
| `PLAYER_ONE_PLUGIN_DISCOVERY_CACHE_MS` |  | Plugin discovery cache lifetime. `0` disables it. | the built-in window | `runtime/src/plugins/discovery.ts` |
| `PLAYER_ONE_PLUGIN_MANIFEST_CACHE_MS` |  | Plugin manifest cache lifetime. `0` disables it. | the built-in window | `runtime/src/plugins/manifest-registry.ts` |
| `PLAYER_ONE_PROFILE` |  |  |  | `runtime/src/node_modules/.cache/jiti/infra-restart.22113d3d.cjs` |
| `PLAYER_ONE_PROVIDER_FIRST_CONTENT_TIMEOUT_MS` |  | Time a provider is given to produce its first content before the turn gives up on it. | the built-in timeout | `runtime/src/agents/pi-embedded-runner/provider-first-content-timeout.ts` |
| `PLAYER_ONE_PUBLIC_URL` |  |  |  | `runtime/src/node_modules/.cache/jiti/browser-human-login.7b228a06.cjs` |
| `PLAYER_ONE_SERVICE_KIND` |  |  |  | `runtime/src/node_modules/.cache/jiti/gateway-credentials.c690d4b1.cjs` |
| `PLAYER_ONE_SERVICE_VERSION` |  |  |  | `runtime/src/node_modules/.cache/jiti/src-version.9e697ad7.mjs` |
| `PLAYER_ONE_SESSION_CACHE_TTL_MS` |  | Session store cache lifetime in milliseconds. | the built-in window | `runtime/src/config/sessions/store-cache.ts` |
| `PLAYER_ONE_SESSION_MANAGER_CACHE_TTL_MS` |  | Session manager cache lifetime in milliseconds. | the built-in window | `runtime/src/agents/pi-embedded-runner/session-manager-cache.ts` |
| `PLAYER_ONE_SHELL_ENV_TIMEOUT_MS` |  |  |  | `runtime/src/node_modules/.cache/jiti/infra-shell-env.33a592b0.cjs` |
| `PLAYER_ONE_SHELL` |  | Shell the agent's command tool runs commands with. | the login shell | `runtime/src/agents/shell-utils.ts` |
| `PLAYER_ONE_SHOW_SECRETS` |  | Set to `0` to keep secret-shaped values out of the status scan output. | shown redacted | `runtime/src/commands/status.scan.ts` |
| `PLAYER_ONE_SKIP_BROWSER_CONTROL_SERVER` |  | Do not start the browser control server. | it starts | `runtime/src/gateway/server-browser.ts` |
| `PLAYER_ONE_SKIP_CANVAS_HOST` |  | Do not start the hosted-page server. | it starts | `runtime/src/canvas-host/server.ts` |
| `PLAYER_ONE_SKIP_CHANNELS` |  | Do not start messaging channels. | channels start | `runtime/src/gateway/server-startup.ts` |
| `PLAYER_ONE_SKIP_GMAIL_WATCHER` |  | Do not start the mail watcher. | the watcher starts | `runtime/src/hooks/gmail-watcher-lifecycle.ts` |
| `PLAYER_ONE_SKIP_PROVIDERS` |  | Do not start provider discovery. | providers start | `runtime/src/gateway/server-startup.ts` |
| `PLAYER_ONE_STATE_DIR` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-pi-embedded-DUcQNGtQ.1273dc36.cjs` |
| `PLAYER_ONE_SUPPRESS_EXTENSION_API_WARNING` |  | Suppress the warning about the deprecated extension API. | warned | `runtime/src/extensionAPI.ts` |
| `PLAYER_ONE_SUPPRESS_NOTES` |  | Suppress the terminal notes the CLI prints. | shown | `runtime/src/terminal/note.ts` |
| `PLAYER_ONE_SUPPRESS_PLUGIN_SDK_COMPAT_WARNING` |  | Suppress the warning about a plugin importing the pre-rename SDK path. | warned | `runtime/src/plugin-sdk/compat.ts` |
| `PLAYER_ONE_SYNC_OPERATION_CAP` |  | Row cap on retained workspace sync operations. | the built-in cap | `runtime/src/infra/db-maintenance/sync-operations-retention.ts` |
| `PLAYER_ONE_SYSTEMD_UNIT` |  |  |  | `runtime/src/node_modules/.cache/jiti/infra-restart.22113d3d.cjs` |
| `PLAYER_ONE_THEME` |  | Terminal interface theme. | detected from the terminal | `runtime/src/tui/theme/theme.ts` |
| `PLAYER_ONE_TURN_TIMING` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-pi-embedded-DUcQNGtQ.1273dc36.cjs` |
| `PLAYER_ONE_VAULT_ALLOW_ENV_KEY` |  | Opt in to reading vault key material from the environment. | off | `runtime/src/node_modules/.cache/jiti/vault-key-provider.7e7d19b2.cjs` |
| `PLAYER_ONE_VAULT_AUTO_INIT` |  |  |  | `runtime/src/node_modules/.cache/jiti/vault-key-provider.7e7d19b2.cjs` |
| `PLAYER_ONE_VAULT_KEY_FILE` |  |  |  | `runtime/src/node_modules/.cache/jiti/vault-key-provider.7e7d19b2.cjs` |
| `PLAYER_ONE_VAULT_KEY_ID` |  | Identifier recorded for an environment-supplied vault key. | `environment-v1` | `runtime/src/node_modules/.cache/jiti/vault-key-provider.7e7d19b2.cjs` |
| `PLAYER_ONE_VAULT_KEY` |  | Vault key material supplied through the environment. Only honoured with the opt-in below, and only when no key file is set. |  | `runtime/src/node_modules/.cache/jiti/vault-key-provider.7e7d19b2.cjs` |
| `PLAYER_ONE_VERSION` |  |  |  | `runtime/src/node_modules/.cache/jiti/src-version.9e697ad7.mjs` |
| `PLAYER_ONE_WINDOWS_TASK_NAME` |  |  |  | `runtime/src/node_modules/.cache/jiti/infra-windows-task-restart.2b24d2d5.cjs` |
| `PLAYER_ONE_WORKSPACE_DIR` |  |  |  | `runtime/src/node_modules/.cache/jiti/catalog-wiring.dfda4b3e.mjs` |
| `PI_BASH_JOB_TTL_MS` |  | Lifetime of a finished background command before its record is dropped. | the built-in window | `runtime/src/agents/bash-process-registry.ts` |
| `PI_CACHE_RETENTION` |  | Prompt cache retention hint. `long` asks for the longer window. | `short` | `runtime/src/agents/openai-ws-stream.ts` |
| `PI_CLEAR_ON_SHRINK` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-tui.ef8df791.cjs` |
| `PI_DEBUG_REDRAW` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-tui.ef8df791.cjs` |
| `PI_EXPERIMENTAL` |  |  |  | `runtime/src/node_modules/.cache/jiti/core-experimental.760b00b2.cjs` |
| `PI_HARDWARE_CURSOR` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-tui.ef8df791.cjs` |
| `PI_MODEL` |  |  |  | `runtime/src/node_modules/.cache/jiti/tools-bash.88b93d79.cjs` |
| `PI_OFFLINE` |  |  |  | `runtime/src/node_modules/.cache/jiti/interactive-interactive-mode.cbb50e3f.cjs` |
| `PI_PACKAGE_DIR` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-config.1cf32022.cjs` |
| `PI_PROVIDER` |  |  |  | `runtime/src/node_modules/.cache/jiti/tools-bash.88b93d79.cjs` |
| `PI_REASONING_LEVEL` |  |  |  | `runtime/src/node_modules/.cache/jiti/tools-bash.88b93d79.cjs` |
| `PI_SESSION_FILE` |  |  |  | `runtime/src/node_modules/.cache/jiti/tools-bash.88b93d79.cjs` |
| `PI_SESSION_ID` |  |  |  | `runtime/src/node_modules/.cache/jiti/tools-bash.88b93d79.cjs` |
| `PI_SHARE_VIEWER_URL` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-config.1cf32022.cjs` |
| `PI_SKIP_VERSION_CHECK` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-main.9c3e2938.cjs` |
| `PI_STARTUP_BENCHMARK` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-main.9c3e2938.cjs` |
| `PI_TELEMETRY` |  |  |  | `runtime/src/node_modules/.cache/jiti/core-telemetry.4c0d6005.cjs` |
| `PI_TIMING` |  |  |  | `runtime/src/node_modules/.cache/jiti/core-timings.8b612cc1.cjs` |
| `PI_TUI_DEBUG` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-tui.ef8df791.cjs` |
| `PI_TUI_WRITE_LOG` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-terminal.69b6a49a.cjs` |
| `PNPM_HOME` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-config.1cf32022.cjs` |
| `SHERPA_ONNX_MODEL_DIR` |  | Directory holding the local speech model files. |  | `runtime/src/media-understanding/runner.ts` |
| `TAVILY_BASE_URL` |  |  |  | `runtime/src/node_modules/.cache/jiti/src-config.de1895a5.cjs` |
| `TEAMCITY_VERSION` |  |  |  | `runtime/src/node_modules/.cache/jiti/supports-color-index.5f9f5d00.cjs` |
| `TERMINAL_EMULATOR` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-terminal-image.69e85525.cjs` |
| `TERMUX_VERSION` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-tui.ef8df791.cjs` |
| `TERM_PROGRAM_VERSION` |  |  |  | `runtime/src/node_modules/.cache/jiti/supports-color-index.5f9f5d00.cjs` |
| `TMUX` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-terminal-image.69e85525.cjs` |
| `VISUAL` |  |  |  | `runtime/src/node_modules/.cache/jiti/core-settings-manager.e43c25fb.cjs` |
| `WARP_SESSION_ID` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-terminal-image.69e85525.cjs` |
| `WARP_TERMINAL_SESSION_UUID` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-terminal-image.69e85525.cjs` |
| `WEZTERM_PANE` |  |  |  | `runtime/src/node_modules/.cache/jiti/dist-terminal-image.69e85525.cjs` |
| `WHISPER_CPP_MODEL` |  | Local transcription model file. |  | `runtime/src/media-understanding/runner.ts` |
| `WORKSPACE_SYNC_CHECKERS` |  | Parallel checkers per sync job. | the built-in value | `runtime/src/workspaces/sync.ts` |
| `WORKSPACE_SYNC_CONCURRENCY` |  | Number of workspace sync jobs run at once. | the built-in value | `runtime/src/workspaces/sync-queue.ts` |
| `WORKSPACE_SYNC_FAST_LIST` |  | Set to `0` to disable recursive listing during sync. | on | `runtime/src/workspaces/sync.ts` |
| `WORKSPACE_SYNC_LIST_CUTOFF` |  | Object count above which the sync switches listing strategy. | the built-in value | `runtime/src/workspaces/sync.ts` |
| `WORKSPACE_SYNC_TRANSFERS` |  | Parallel transfers per sync job. | the built-in value | `runtime/src/workspaces/sync.ts` |
| `XDG_SESSION_TYPE` |  |  |  | `runtime/src/node_modules/.cache/jiti/utils-clipboard-image.15cff27c.cjs` |

### Reaching the other services

How the runtime finds the search, voice, memory and flow components.

| Name | Legacy alias | Meaning | Default | Read in |
| --- | --- | --- | --- | --- |
| `CLAWDBOT_GATEWAY_TOKEN` |  | Historical spelling of the listener token, read as a fallback by the voice tunnel. |  | `runtime/src/voice/tunnel-runtime.ts` |
| `PLAYER_ONE_FLOW_INPUT_JSON` |  | Input a flow run starts with, inline. |  | `runtime/src/flowdown/runtime/artifact-runner.ts` |
| `PLAYER_ONE_FLOW_INPUT_PATH` |  | Input a flow run starts with, as a file. |  | `runtime/src/flowdown/runtime/artifact-runner.ts` |
| `PLAYER_ONE_FOLD_SEARCH_CONCURRENCY` |  | Concurrent searches against one semantic index endpoint. | the built-in width | `runtime/src/knowledge/fold-client.ts` |
| `PLAYER_ONE_RESUME_EVENT_JSON` |  | Event a paused flow resumes with, inline. |  | `runtime/src/flowdown/runtime/artifact-runner.ts` |
| `PLAYER_ONE_RESUME_EVENT_PATH` |  | Event a paused flow resumes with, as a file. |  | `runtime/src/flowdown/runtime/artifact-runner.ts` |
| `PLAYER_ONE_RUNTIME_GATEWAY_CAPABILITY` |  | Capability token a flow provider process presents to the runtime. |  | `runtime/src/flowdown/runtime/provider-supervisor.ts` |
| `PLAYER_ONE_RUNTIME_GATEWAY_TOKEN` |  | Listener token for that session, recognised as a platform credential name. |  | `runtime/src/vault/platform-credential-env.ts` |
| `PLAYER_ONE_RUNTIME_GATEWAY_URL` |  | Loopback runtime URL a flow provider process is given. | loopback on the configured port | `runtime/src/flowdown/runtime/provider-supervisor.ts` |
| `FLOWDOWN_ACCEPTANCE_SMOKE` |  | Acceptance smoke mode for the flow channel sender. | off | `runtime/src/channels/runtime-channel-send.ts` |
| `FLOWDOWN_AGENT_GATEWAY_TOKEN` |  | Token the flow runtime presents on that connection. |  | `runtime/src/gateway/loopback/client.ts` |
| `FLOWDOWN_AGENT_GATEWAY_WS_URL` |  | WebSocket the flow runtime uses to reach the runtime. | loopback on the configured port | `runtime/src/gateway/loopback/subagent-backend.ts` |
| `FLOWDOWN_APP_DATA_ROOT` |  | Root for data a flow writes. | `<stateDir>/flowdown-app-data` | `runtime/src/flowdown/runtime/artifact-runner.ts` |
| `FLOWDOWN_BACKBONES_DIR` |  | Directory holding the flow backbones. | the bundled directory | `runtime/src/flowdown/runtime/artifact-runner.ts` |
| `FLOWDOWN_CLI_PATH` |  | Path to the flow runtime CLI. | the bundled CLI | `runtime/src/flowdown/runtime/artifact-runner.ts` |
| `FLOWDOWN_CONDUCTOR_SPAWN` |  | Run a flow through the conductor rather than in process. | off | `runtime/src/gateway/player-one-registrations/runtime/flowRunsTool.ts` |
| `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS` |  | Stop a flow sending anything outside the installation. Used when exercising a flow. | off | `runtime/src/channels/runtime-channel-send.ts` |
| `FLOWDOWN_DRY_RUN` |  | Plan a flow without running its steps. | off | `runtime/src/flowdown/runtime/artifact-runner.ts` |
| `FLOWDOWN_LINT_PROMPT_PATH` |  | Prompt file used by the flow linter. | the bundled prompt | `runtime/src/flowdown/lib/pass2.ts` |
| `FLOWDOWN_RUNTIME_JS_DIR` |  | Directory holding the compiled flow runtime. | the bundled directory | `runtime/src/flowdown/runtime/artifact-runner.ts` |
| `FLOWDOWN_RUNTIME_TIMEOUT_MS` |  | Timeout for a flow run. | the built-in timeout | `runtime/src/flowdown/runtime/artifact-runner.ts` |
| `FLOWDOWN_TEST_MODE` |  | Run a flow in test mode. | off | `runtime/src/flowdown/runtime/artifact-runner.ts` |
| `FLOWDOWN_VAULT_BINDINGS_JSON` |  | Vault bindings handed to a flow run. |  | `runtime/src/flowdown/runtime/artifact-runner.ts` |
| `FOLD_ENDPOINTS` |  | Multiple semantic index endpoints with their credentials. |  | `runtime/src/context-sources/service.ts` |
| `FOLD_TOKEN` |  | Token for the semantic index endpoint named by `FOLD_URL`. |  | `runtime/src/context-sources/service.ts` |
| `FOLD_URL` |  | Semantic index endpoint. | from config | `runtime/src/knowledge/fold-client.ts` |
| `MATRIX_HOMESERVER` |  | Matrix homeserver, read during channel migration. |  | `runtime/src/infra/matrix-migration-config.ts` |
| `MATRIX_USER_ID` |  | Matrix user id, read during channel migration. |  | `runtime/src/infra/matrix-migration-config.ts` |
| `PLAYER_ONE_APNS_KEY_ID` |  | Push notification key id. |  | `runtime/src/infra/push-apns.ts` |
| `PLAYER_ONE_APNS_PRIVATE_KEY_P8` |  | Push notification signing key in its file format. |  | `runtime/src/infra/push-apns.ts` |
| `PLAYER_ONE_APNS_PRIVATE_KEY_PATH` |  | Path to the push notification signing key. |  | `runtime/src/infra/push-apns.ts` |
| `PLAYER_ONE_APNS_PRIVATE_KEY` |  | Push notification signing key. |  | `runtime/src/infra/push-apns.ts` |
| `PLAYER_ONE_APNS_RELAY_ALLOW_HTTP` |  | Allow an unencrypted push relay endpoint. | off | `runtime/src/infra/push-apns.relay.ts` |
| `PLAYER_ONE_APNS_RELAY_BASE_URL` |  | Push relay endpoint. |  | `runtime/src/infra/push-apns.relay.ts` |
| `PLAYER_ONE_APNS_RELAY_TIMEOUT_MS` |  | Push relay request timeout. | from config | `runtime/src/infra/push-apns.relay.ts` |
| `PLAYER_ONE_APNS_TEAM_ID` |  | Push notification team id. |  | `runtime/src/infra/push-apns.ts` |
| `PLAYER_ONE_MODEL` |  | Model the flow compiler asks for. | `default` | `runtime/src/flowdown/lib/pass2.ts` |
| `PLAYER_ONE_TOKEN` |  | Token for that call. |  | `runtime/src/flowdown/lib/pass2.ts` |
| `PLAYER_ONE_URL` |  | Endpoint the flow compiler calls for its model pass. | the local runtime | `runtime/src/flowdown/lib/pass2.ts` |
| `SEARCH_INDEXER_API_KEY` |  | Key presented to the full-text search service. |  | `runtime/src/search/search-indexer.ts` |
| `SEARCH_INDEXER_CONCURRENCY` |  | Concurrent reads against the search service. `0` is unbounded. | `2` | `runtime/src/search/search-indexer.ts` |
| `SEARCH_INDEXER_FULL_REINDEX_TIMEOUT_MS` |  | Timeout for a full reindex request. | `180000` | `runtime/src/search/search-indexer.ts` |
| `SEARCH_INDEXER_READ_TIMEOUT_MS` |  | Read timeout against the search service. | `10000` | `runtime/src/search/search-indexer.ts` |
| `SEARCH_INDEXER_URL` |  | Full-text search service endpoint. | from config | `runtime/src/search/search-indexer.ts` |
| `SEARCH_INDEXER_WORKSPACE_DEBOUNCE_MS` |  | Debounce before a changed workspace is reindexed. | `10000` | `runtime/src/search/search-indexer.ts` |
| `SEARCH_INDEXER_WRITE_TIMEOUT_MS` |  | Write timeout against the search service. | `60000` | `runtime/src/search/search-indexer.ts` |
| `VOICE_AUTH_SECRET` |  | Shared secret for voice session authentication. The same value must be set on both sides. |  | `runtime/src/gateway/server-methods/voice.ts` |
| `VOICE_BOT_PUBLIC_URL` |  | Browser-facing URL of the voice service, returned to the web UI, which opens only a call's audio WebSocket under it. The runtime starts and ends calls at `VOICE_BOT_URL`'s host over HTTP. |  | `runtime/src/voice/config.ts` |
| `VOICE_BOT_URL` |  | Internal tunnel endpoint the runtime connects out to on start. Voice mode is hidden without it. |  | `runtime/src/voice/config.ts` |

### Diagnostics and tracing

All off unless set. Each writes extra output; several write files under the state directory.

| Name | Legacy alias | Meaning | Default | Read in |
| --- | --- | --- | --- | --- |
| `PLAYER_ONE_BOOT_GC` |  | Force a garbage collection during boot profiling. Set to `on`. | off | `runtime/src/infra/boot-profiler.ts` |
| `PLAYER_ONE_BOOT_HEAPSNAPSHOT` |  | Write a heap snapshot during boot. | off | `runtime/src/gateway/player-one-boot.ts` |
| `PLAYER_ONE_BOOT_MARKS` |  | Print one `[core-boot]` line per boot mark as it is recorded, beside the two window lines and the boot timing summary every boot prints. Set to `1`, `true`, `yes` or `on`. | off | `runtime/src/gateway/core-boot-trace.ts` |
| `PLAYER_ONE_BOOT_TRACE` |  | Trace module loading during boot. | off | `runtime/src/infra/boot-module-trace.ts` |
| `EASY_CHAT_HISTORY_PERF` | `OPENCLAW_CHAT_HISTORY_PERF` | Log timing for chat history reads. | off | `runtime/src/gateway/server-methods/chat.ts` |
| `EASY_DEBUG_INGRESS_TIMING` | `OPENCLAW_DEBUG_INGRESS_TIMING` | Log per-stage timing for an inbound message. | off | `runtime/src/agents/model-catalog.ts` |
| `EASY_LOG_LEVEL` | `OPENCLAW_LOG_LEVEL` | Log level for the process. | from config | `runtime/src/logging/env-log-level.ts` |
| `PLAYER_ONE_SESSION_READALL_DEBUG` |  | Log timing for full session reads. | off | `runtime/src/config/sessions/sessions-db.ts` |
| `EASY_TURN_TIMING` | `OPENCLAW_TURN_TIMING` | Log per-turn timing. | off | `runtime/src/agents/pi-embedded-runner/turn-timing-hooks.ts` |
| `PLAYER_ONE_WATCHDOG_DRILL_BLOCK_AFTER_MS` |  | Deliberately block the event loop after this many milliseconds, so a watchdog restart can be observed. Only honoured when the watchdog is armed. | off | `runtime/src/infra/systemd-watchdog.ts` |
| `PLAYER_ONE_WATCHDOG_RESTART_MARKER` |  | Marker a watchdog restart hook writes, turned into a journal line and a durable operator card on the next boot. |  | `runtime/src/infra/systemd-watchdog.ts` |
| `PLAYER_ONE_CACHE_TRACE_FILE` |  | File the cache trace is written to. | under the state directory | `runtime/src/agents/cache-trace.ts` |
| `PLAYER_ONE_CACHE_TRACE_MESSAGES` |  | Include messages in the cache trace. | from config | `runtime/src/agents/cache-trace.ts` |
| `PLAYER_ONE_CACHE_TRACE_PROMPT` |  | Include the prompt in the cache trace. | from config | `runtime/src/agents/cache-trace.ts` |
| `PLAYER_ONE_CACHE_TRACE_SYSTEM` |  | Include the system prompt in the cache trace. | from config | `runtime/src/agents/cache-trace.ts` |
| `PLAYER_ONE_CACHE_TRACE` |  | Trace prompt cache behaviour. | off | `runtime/src/agents/cache-trace.ts` |
| `PLAYER_ONE_CHAT_TRACE` |  | Trace chat message handling. | off | `runtime/src/logging/chat-trace.ts` |
| `PLAYER_ONE_CONFIG_DOC_BASELINE_DEBUG` |  | Log the config document baseline comparison. | off | `runtime/src/config/doc-baseline.ts` |
| `PLAYER_ONE_DEBUG_HEALTH` |  | Verbose output from the health command. | off | `runtime/src/commands/health.ts` |
| `PLAYER_ONE_DEBUG_MEMORY_EMBEDDINGS` |  | Log memory embedding work. | off | `runtime/src/memory/embeddings-debug.ts` |
| `PLAYER_ONE_DIAGNOSTICS` |  | Comma separated diagnostic flags. | from config | `runtime/src/infra/diagnostic-flags.ts` |
| `PLAYER_ONE_PLUGIN_LOADER_DEBUG_STACKS` |  | Include stack traces in plugin loader errors. | off | `runtime/src/plugins/loader.ts` |
| `PLAYER_ONE_RAW_STREAM_PATH` |  | Where that raw stream is written. | under the state directory | `runtime/src/agents/pi-embedded-subscribe.raw-stream.ts` |
| `PLAYER_ONE_RAW_STREAM` |  | Write the raw provider stream to disk. | off | `runtime/src/agents/pi-embedded-subscribe.raw-stream.ts` |
| `PLAYER_ONE_WATCH_COMMAND` |  | Command recorded with that audit entry. |  | `runtime/src/config/io.ts` |
| `PLAYER_ONE_WATCH_MODE` |  | Marks the process as a file-watch run, recorded in the config audit trail. | off | `runtime/src/config/io.ts` |
| `PLAYER_ONE_WATCH_SESSION` |  | Session identifier recorded with that audit entry. |  | `runtime/src/config/io.ts` |

### Development, install and image build

Developer and packaging switches. Setting one on a live installation is not supported.

| Name | Legacy alias | Meaning | Default | Read in |
| --- | --- | --- | --- | --- |
| `EASY_BETA` | `OPENCLAW_BETA` | Install the beta channel. | off | install and container scripts |
| `PLAYER_ONE_BROWSER_LOGIN_DOCKER_IMAGE` |  | Image used for the visible browser login handoff. A bare-metal host must build it. |  | `runtime/src/browser/human-login.ts` |
| `PLAYER_ONE_BROWSER_LOGIN_DOCKER_PATH` |  | Docker binary used for that handoff. | `docker` | `runtime/src/browser/human-login.ts` |
| `PLAYER_ONE_DEV_FAKE_COMPACTION_V2_FIXTURE` |  | Fixture the fake provider replays for a compaction scenario. |  | `runtime/src/dev-fake/server.ts` |
| `PLAYER_ONE_DEV_FAKE_COMPACTION_V2_TRANSPORT_OK` |  | Let that scenario report a healthy transport. | off | `runtime/src/dev-fake/server.ts` |
| `PLAYER_ONE_DEV_FAKE_PROVIDER_FAIL_EVERY` |  | Fail every nth request. | never | `runtime/src/dev-fake/failure-modes.ts` |
| `PLAYER_ONE_DEV_FAKE_PROVIDER_FAIL_MODE` |  | Failure mode it simulates. | none | `runtime/src/dev-fake/failure-modes.ts` |
| `PLAYER_ONE_DEV_FAKE_PROVIDER_PORT` |  | Port for that provider. | `19790` | `runtime/src/dev-fake/catalog.ts` |
| `PLAYER_ONE_DEV_FAKE_PROVIDER_STREAM_FAIL_AFTER` |  | Break the stream after this many chunks. | never | `runtime/src/dev-fake/failure-modes.ts` |
| `PLAYER_ONE_DEV_FAKE_PROVIDER` |  | Start the loopback echo provider used to exercise compaction and overflow. Leave unset on a live installation. | off | `runtime/src/dev-fake/index.ts` |
| `EASY_DOCKER_APT_PACKAGES` | `OPENCLAW_DOCKER_APT_PACKAGES` | Extra Debian packages baked into the image. | none | install and container scripts |
| `EASY_DOCKER_APT_UPGRADE` | `OPENCLAW_DOCKER_APT_UPGRADE` | Set to `0` to skip the package upgrade during the image build. | on | install and container scripts |
| `EASY_DOCKER_GPG_FINGERPRINT` | `OPENCLAW_DOCKER_GPG_FINGERPRINT` | Expected fingerprint of the Docker signing key during the image build. | pinned in the Dockerfile | install and container scripts |
| `EASY_DRY_RUN` | `OPENCLAW_DRY_RUN` | Print what the install script would do without doing it. | off | install and container scripts |
| `PLAYER_ONE_MODEL_CATALOGUE_URL` |  | Where the published model catalogue index is read. Tests point it at a local server. | `https://models.1p.dev/models/index.json` | `runtime/src/catalog/catalogue-refresh.ts` |
| `PLAYER_ONE_THINKING_BINDING_MISMATCH` |  | Set to `error` to have a model that binds its thinking refuse a request whose earlier conversation changed, instead of dropping the affected thinking block. For tests and test instances, where such an edit can only be a bug. | `drop_block` | `runtime/src/agents/pi-embedded-runner/anthropic-request-shape.ts` |
| `EASY_GIT_UPDATE` | `OPENCLAW_GIT_UPDATE` | Update the git checkout during install. | on | install and container scripts |
| `EASY_GUM_VERSION` | `OPENCLAW_GUM_VERSION` | Version of the prompt helper the install script downloads. | pinned in the script | install and container scripts |
| `EASY_INSTALL_BROWSER` | `OPENCLAW_INSTALL_BROWSER` | Install a browser into the image. | off | install and container scripts |
| `EASY_INSTALL_DOCKER_CLI` | `OPENCLAW_INSTALL_DOCKER_CLI` | Install the Docker CLI into the image. | off | install and container scripts |
| `EASY_INSTALL_METHOD` | `OPENCLAW_INSTALL_METHOD` | Install method the script uses. | chosen by the script | install and container scripts |
| `EASY_INSTALL_SH_NO_RUN` | `OPENCLAW_INSTALL_SH_NO_RUN` | Source the install script without running it. | off | install and container scripts |
| `EASY_NODE_BOOKWORM_DIGEST` | `OPENCLAW_NODE_BOOKWORM_DIGEST` | Digest of that base image. | pinned in the Dockerfile | install and container scripts |
| `EASY_NODE_BOOKWORM_IMAGE` | `OPENCLAW_NODE_BOOKWORM_IMAGE` | Base image for the build stages. | pinned in the Dockerfile | install and container scripts |
| `EASY_NODE_BOOKWORM_SLIM_DIGEST` | `OPENCLAW_NODE_BOOKWORM_SLIM_DIGEST` | Digest of that slim base image. | pinned in the Dockerfile | install and container scripts |
| `EASY_NODE_BOOKWORM_SLIM_IMAGE` | `OPENCLAW_NODE_BOOKWORM_SLIM_IMAGE` | Slim base image for the runtime stage. | pinned in the Dockerfile | install and container scripts |
| `PLAYER_ONE_NOVNC_WEB_ROOT` |  | Web root for the noVNC viewer in that handoff. | `/usr/share/novnc` | `runtime/src/browser/human-login.ts` |
| `EASY_NO_ONBOARD` | `OPENCLAW_NO_ONBOARD` | Skip onboarding after install. | off | install and container scripts |
| `EASY_NO_PROMPT` | `OPENCLAW_NO_PROMPT` | Never prompt during install. | off | install and container scripts |
| `EASY_NPM_LOGLEVEL` | `OPENCLAW_NPM_LOGLEVEL` | Log level for the package install. | `error` | install and container scripts |
| `PLAYER_ONE_OPENBOX_PATH` |  | Window manager for that handoff. | `openbox` | `runtime/src/browser/human-login.ts` |
| `EASY_TAGLINE_INDEX` | `OPENCLAW_TAGLINE_INDEX` | Pin the tagline the installer prints. | random | install and container scripts |
| `PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL` |  | Receiver URL for the connection test service. |  | `runtime/src/connections/player-one-test-service-oauth.ts` |
| `EASY_VARIANT` | `OPENCLAW_VARIANT` | Image variant to build. | `default` | install and container scripts |
| `EASY_VAULT_ALLOW_ENV_KEY` | `OPENCLAW_VAULT_ALLOW_ENV_KEY` |  |  | install and container scripts |
| `EASY_VAULT_KEY_ID` | `OPENCLAW_VAULT_KEY_ID` |  |  | install and container scripts |
| `EASY_VAULT_KEY` | `OPENCLAW_VAULT_KEY` |  |  | install and container scripts |
| `EASY_VERBOSE` | `OPENCLAW_VERBOSE` | Verbose install output. | off | install and container scripts |
| `EASY_VERIFY_INSTALL` | `OPENCLAW_VERIFY_INSTALL` | Verify the install once it finishes. | off | install and container scripts |
| `PLAYER_ONE_VNCPASSWD_PATH` |  | VNC password tool for that handoff. | `vncpasswd` | `runtime/src/browser/human-login.ts` |
| `PLAYER_ONE_WEBSOCKIFY_PATH` |  | websockify binary for that handoff. | `websockify` | `runtime/src/browser/human-login.ts` |
| `PLAYER_ONE_WMCTRL_PATH` |  | Window control tool for that handoff. | `wmctrl` | `runtime/src/browser/human-login.ts` |
| `PLAYER_ONE_XSET_PATH` |  | X settings tool for that handoff. | `xset` | `runtime/src/browser/human-login.ts` |
| `PLAYER_ONE_XTIGERVNC_PATH` |  | VNC server binary for that handoff. | `Xtigervnc` | `runtime/src/browser/human-login.ts` |
| `FLOWDOWN_ACCEPTANCE_AGENT_FIXTURES_JSON` |  | Agent fixtures for a flow acceptance run. |  | `runtime/src/flowdown/builds/acceptance.ts` |
| `FLOWDOWN_ACCEPTANCE_ATTEMPT_ID` |  | Attempt id for a flow acceptance run. |  | `runtime/src/flowdown/runtime/artifact-runner.ts` |
| `FLOWDOWN_ACCEPTANCE_REQUIRE_AGENT_FIXTURES` |  | Fail a flow acceptance run that has no fixtures. | off | `runtime/src/flowdown/builds/acceptance.ts` |
| `PLAYER_ONE_LIVE_TEST` |  | Enable the tests that call a real provider. | off | `runtime/src/agents/live-test-helpers.ts` |
| `PLAYER_ONE_TEST_CONFIG_OVERWRITE_LOG` |  | Log config overwrites under the test runner. | off | `runtime/src/config/io.ts` |
| `PLAYER_ONE_TEST_CONFIG_WRITE_ANOMALY_LOG` |  | Log config write anomalies under the test runner. | off | `runtime/src/config/io.ts` |
| `PLAYER_ONE_TEST_CONSOLE` |  | Let log output through under the test runner. | off | `runtime/src/logging/console.ts` |
| `OPENCLAW_TEST_FAST` |  | Keep databases in memory for a fast test run. | off | `runtime/src/easy-db/database.ts` |
| `PLAYER_ONE_TEST_FILE_LOG` |  | Write the log file under the test runner. | off | `runtime/src/logging/logger.ts` |
| `PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS` |  | Handshake timeout under the test runner only. |  | `runtime/src/gateway/server-constants.ts` |
| `PLAYER_ONE_TEST_MEMORY_UNSAFE_REINDEX` |  | Allow a memory reindex a test would otherwise refuse. | off | `runtime/src/memory/manager-sync-ops.ts` |
| `PLAYER_ONE_TEST_MINIMAL_GATEWAY` |  | Start the smallest usable runtime under the test runner. `0` forces the full boot, which is what `pnpm -C runtime test:gateway:full-boot` sets. | off | `runtime/src/canon/test-gateway-mode.ts` |
| `PLAYER_ONE_TEST_ROUTING_DB` |  | Routing database file for a test. |  | `runtime/src/agents/routing/store.ts` |
| `PLAYER_ONE_TEST_RUNTIME_LOG` |  | Log runtime start and stop under the test runner. | off | `runtime/src/runtime.ts` |
| `PLAYER_ONE_TEST_TAILSCALE_BINARY` |  | Tailscale binary a test forces. |  | `runtime/src/infra/tailscale.ts` |
| `PLAYER_ONE_TEST_VAULT_BOOT_MIGRATION` |  | Run the vault boot migration under the test runner. | off | `runtime/src/gateway/server.impl.ts` |

### Credentials for model and tool providers

Provider keys are recognised by provider id. The map is generated from the extension manifests into `runtime/src/plugins/bundled-provider-auth-env-vars.generated.ts` and merged with the core entries in `runtime/src/secrets/provider-env-vars.ts`. The first name listed for a provider wins. Beyond these, a provider also accepts `PLAYER_ONE_LIVE_<PROVIDER>_KEY` for a single key and `<PROVIDER>_API_KEY_<n>` for a rotation set, derived by `getProviderRotationEnvSpec`.

Setting a provider key in the environment is the fallback path. The supported path is to connect the provider, which stores the credential in the vault; see [Models, providers and routing](../subsystems/models.md).

Two names in this table are platform credentials, which no provider key lookup reads: `GOOGLE_API_KEY` is Fold's embedding key and `GROQ_API_KEY` is Player One Provider's voice key (`runtime/src/vault/platform-credential-env.ts`).

| Provider id | Names accepted, in order |
| --- | --- |
| `anthropic` | `ANTHROPIC_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` |
| `brave` | `BRAVE_API_KEY` |
| `byteplus` | `BYTEPLUS_API_KEY` |
| `cerebras` | `CEREBRAS_API_KEY` |
| `chutes` | `CHUTES_API_KEY`, `CHUTES_OAUTH_TOKEN` |
| `clawhub` | `PLAYER_ONE_CLAWHUB_TOKEN`, `CLAWHUB_TOKEN`, `CLAWHUB_AUTH_TOKEN` |
| `cloudflare-ai-gateway` | `CLOUDFLARE_AI_GATEWAY_API_KEY` |
| `deepgram` | `DEEPGRAM_API_KEY` |
| `deepseek` | `DEEPSEEK_API_KEY` |
| `elevenlabs` | `ELEVENLABS_API_KEY`, `XI_API_KEY` |
| `exa` | `EXA_API_KEY` |
| `fal` | `FAL_KEY` |
| `firecrawl` | `FIRECRAWL_API_KEY` |
| `github-copilot` | `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN` |
| `google` | `GEMINI_API_KEY`, `GOOGLE_API_KEY` |
| `groq` | `GROQ_API_KEY` |
| `huggingface` | `HUGGINGFACE_HUB_TOKEN`, `HF_TOKEN` |
| `kilocode` | `KILOCODE_API_KEY` |
| `kimi` | `KIMI_API_KEY`, `KIMICODE_API_KEY` |
| `kimi-coding` | `KIMI_API_KEY`, `KIMICODE_API_KEY` |
| `litellm` | `LITELLM_API_KEY` |
| `minimax` | `MINIMAX_API_KEY` |
| `minimax-portal` | `MINIMAX_OAUTH_TOKEN`, `MINIMAX_API_KEY` |
| `mistral` | `MISTRAL_API_KEY` |
| `modelstudio` | `MODELSTUDIO_API_KEY` |
| `moonshot` | `MOONSHOT_API_KEY` |
| `nvidia` | `NVIDIA_API_KEY` |
| `ollama` | `OLLAMA_API_KEY` |
| `openai` | `OPENAI_API_KEY` |
| `opencode` | `OPENCODE_API_KEY`, `OPENCODE_ZEN_API_KEY` |
| `opencode-go` | `OPENCODE_API_KEY`, `OPENCODE_ZEN_API_KEY` |
| `openrouter` | `OPENROUTER_API_KEY` |
| `perplexity` | `PERPLEXITY_API_KEY`, `OPENROUTER_API_KEY` |
| `qianfan` | `QIANFAN_API_KEY` |
| `sglang` | `SGLANG_API_KEY` |
| `synthetic` | `SYNTHETIC_API_KEY` |
| `tavily` | `TAVILY_API_KEY` |
| `together` | `TOGETHER_API_KEY` |
| `venice` | `VENICE_API_KEY` |
| `vercel-ai-gateway` | `AI_GATEWAY_API_KEY` |
| `vllm` | `VLLM_API_KEY` |
| `volcengine` | `VOLCANO_ENGINE_API_KEY` |
| `voyage` | `VOYAGE_API_KEY` |
| `xai` | `XAI_API_KEY` |
| `xiaomi` | `XIAOMI_API_KEY` |
| `zai` | `ZAI_API_KEY`, `Z_AI_API_KEY` |

Five more credential names are read directly rather than through that map: `CHUTES_CLIENT_ID`, `CHUTES_CLIENT_SECRET`, `MINIMAX_CODE_PLAN_KEY`, `PLAYER_ONE_LIVE_GEMINI_KEY`, `PLAYER_ONE_LIVE_OPENAI_KEY`. The first two are the OAuth client pair for `chutes`, the third is an alternative plan key for `minimax`, and the last two are single live keys under the rotation naming above.

### Credentials for channels and plugins

The registry in `runtime/src/vault/migration/integration-env.ts` maps a credential name to the config path it belongs at. A bundled extension reads the name directly at boot, and the vault migration moves a value it finds into the vault and rewrites the config path to a reference. Matrix also accepts a per-account name of the form `MATRIX_<ACCOUNT>_ACCESS_TOKEN`.

| Name | Channel or plugin | Config path it fills |
| --- | --- | --- |
| `DISCORD_BOT_TOKEN` | `discord` | `channels.discord.token` |
| `FEISHU_APP_SECRET` | `feishu` | `channels.feishu.appSecret` |
| `IRC_NICKSERV_PASSWORD` | `irc` | `channels.irc.nickserv.password` |
| `IRC_PASSWORD` | `irc` | `channels.irc.password` |
| `LINE_CHANNEL_ACCESS_TOKEN` | `line` | `channels.line.channelAccessToken` |
| `LINE_CHANNEL_SECRET` | `line` | `channels.line.channelSecret` |
| `MATRIX_ACCESS_TOKEN` | `matrix` | `channels.matrix.accessToken` |
| `MATRIX_PASSWORD` | `matrix` | `channels.matrix.password` |
| `MATTERMOST_BOT_TOKEN` | `mattermost` | `channels.mattermost.botToken` |
| `MSTEAMS_APP_PASSWORD` | `msteams` | `channels.msteams.appPassword` |
| `NEXTCLOUD_TALK_BOT_SECRET` | `nextcloud-talk` | `channels.nextcloud-talk.botSecret` |
| `NOSTR_PRIVATE_KEY` | `nostr` | `channels.nostr.privateKey` |
| `SLACK_APP_TOKEN` | `slack` | `channels.slack.appToken` |
| `SLACK_BOT_TOKEN` | `slack` | `channels.slack.botToken` |
| `SLACK_USER_TOKEN` | `slack` | `channels.slack.userToken` |
| `SYNOLOGY_CHAT_INCOMING_URL` | `synology-chat` | `channels.synology-chat.incomingUrl` |
| `SYNOLOGY_CHAT_TOKEN` | `synology-chat` | `channels.synology-chat.token` |
| `TELEGRAM_BOT_TOKEN` | `telegram` | `channels.telegram.botToken` |
| `PLAYER_ONE_TWITCH_ACCESS_TOKEN` | `twitch` | `channels.twitch.accessToken` |
| `NGROK_AUTHTOKEN` | `voice-call` | `plugins.entries.voice-call.config.tunnel.ngrokAuthToken` |
| `PLIVO_AUTH_TOKEN` | `voice-call` | `plugins.entries.voice-call.config.plivo.authToken` |
| `TELNYX_API_KEY` | `voice-call` | `plugins.entries.voice-call.config.telnyx.apiKey` |
| `TWILIO_AUTH_TOKEN` | `voice-call` | `plugins.entries.voice-call.config.twilio.authToken` |
| `ZALO_BOT_TOKEN` | `zalo` | `channels.zalo.botToken` |

A sandboxed agent does not see these. `runtime/src/agents/sandbox/sanitize-env-vars.ts` blocks the names it lists plus anything ending in `API_KEY`, `TOKEN`, `PASSWORD`, `PRIVATE_KEY` or `SECRET`, and lets only a short allow list through.

A separate policy protects the process itself rather than its credentials. `runtime/src/infra/host-env-security.ts` reads `runtime/src/infra/host-env-security-policy.json` and refuses 30 names that change how a process loads code (`NODE_OPTIONS`, `PYTHONPATH`, `BASH_ENV` and the like), the prefixes `LD_`, `DYLD_` and `BASH_FUNC_`, and a further 42 names plus the `GIT_CONFIG_` and `NPM_CONFIG_` prefixes when they arrive as an override. That is why `.env` in the state directory cannot smuggle one into a service definition.

### Host environment the runtime reads and does not own

These are set by the operating system, the shell, the supervisor or the toolchain. The runtime reads them to work out where it is running and what it may use. Setting one changes the runtime's behaviour only as far as it changes the host's.

- **Home, user and standard directories.** `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `PROGRAMFILES`, `WINDIR`, `USER`, `USERNAME`, `USERDOMAIN`, `LOGNAME`, `SUDO_USER`, `TMPDIR`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_BIN_HOME`.
- **Shell and command lookup.** `PATH`, `PATHEXT`, `SHELL`, `BASH_VERSION`, `ZSH_VERSION`, `FISH_VERSION`, `KSH_VERSION`, `NU_VERSION`, `NUSHELL_VERSION`, `POWERSHELL_DISTRIBUTION_CHANNEL`, `MSYSTEM`.
- **Terminal capability and colour.** `TERM`, `TERM_PROGRAM`, `COLORTERM`, `COLORFGBG`, `NO_COLOR`, `FORCE_COLOR`, `WT_SESSION`.
- **Where the process is running.** `KUBERNETES_SERVICE_HOST`, `CODESPACES`, `REMOTE_CONTAINERS`, `GITHUB_ACTIONS`, `SSH_CLIENT`, `SSH_CONNECTION`, `SSH_TTY`, `WSL_INTEROP`, `WSL_DISTRO_NAME`, `WSLENV`, `DISPLAY`, `WAYLAND_DISPLAY`.
- **Node, package managers and toolchains.** `NODE_ENV`, `NODE_OPTIONS`, `NODE_NO_WARNINGS`, `NODE_EXTRA_CA_CERTS`, `NODE_USE_SYSTEM_CA`, `NODE_DISABLE_COMPILE_CACHE`, `NODE_LLAMA_CPP_SKIP_DOWNLOAD`, `NPM_CONFIG_AUDIT`, `NPM_CONFIG_CACHE`, `NPM_CONFIG_FUND`, `NPM_CONFIG_SCRIPT_SHELL`, `NPM_CONFIG_UPDATE_NOTIFIER`, `NVM_DIR`, `BUN_INSTALL`, `MISE_DATA_DIR`, `HOMEBREW_PREFIX`, `HOMEBREW_BREW_FILE`, `CODEX_HOME`, `CLOUDSDK_PYTHON`.
- **Outbound proxies.** `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`.
- **Service supervision.** `NOTIFY_SOCKET`, `WATCHDOG_USEC`, `LAUNCH_JOB_LABEL`, `LAUNCH_JOB_NAME`, `XPC_SERVICE_NAME`.
- **Test runner.** `VITEST`, `VITEST_POOL_ID`.

## Web UI build

Vite inlines these at build time, so changing one means rebuilding the UI image. They are declared in `ui/src/vite-env.d.ts` and passed as build arguments in `Dockerfile.ui`.

| Name | Meaning | Read in |
| --- | --- | --- |
| `VITE_API_URL` | Declared as a build argument in `Dockerfile.ui` and read by no source file at this commit. | `Dockerfile.ui` |
| `VITE_APP_VERSION` | Version string shown on the Settings page. The image build passes the build version. | `ui/src/pages/Settings.tsx` |
| `VITE_AUTH_MODE` | Declared as a build argument in `Dockerfile.ui` and read by no source file at this commit. | `Dockerfile.ui` |
| `VITE_CHAT_DEBUG` | Chat debug logging in the browser console. | `ui/src/lib/chat-debug.ts` |
| `VITE_PLAYER_ONE_AUTH_URL` | Origin the UI sends authentication and device calls to. | `ui/src/gateway/settings.ts` |
| `VITE_ENABLE_DEVELOPMENT` | Shows the Development entry in the sidebar. Off unless set to `1` or `true`. | `ui/src/contexts/DevelopmentModeContext.tsx`, `ui/src/pages/Settings.tsx` |
| `VITE_NO_HTTPS` | Serve the development server over plain HTTP instead of the local certificate. | `ui/vite.config.ts` |
| `VITE_SIDECAR_URL` | Legacy deployment alias for `VITE_PLAYER_ONE_AUTH_URL`. Pointing it at a remote installation is how the development server runs against one. | `ui/src/gateway/settings.ts`, `ui/vite.config.ts` |
| `VITE_SITE_URL` | Public site URL, substituted into the social preview tags in `index.html`. | `ui/index.html` |

## Services

### Search indexer

Every setting is an environment variable; there is no config file. `loadConfig` in `services/search-indexer/src/config.ts` validates them, and `services/search-indexer/.env.example` carries a worked set. Two names still spell the runtime's old name.

Every path below is required and none is derived. The service runs in its own container and cannot import the runtime's path canon, so it is told where each tree landed rather than resolving anything itself; an unset or blank one is a startup error naming the variable.

| Name | Meaning | Default |
| --- | --- | --- |
| `SEARCH_INDEXER_API_KEY` | Key callers must present. Empty means no authentication. | empty |
| `SEARCH_INDEXER_DB_PATH` | SQLite database file. Required. |  |
| `SEARCH_INDEXER_FULL_SWEEP_RETRY_DELAY_MS` | Pause before retrying a full sweep that failed part way. `0` disables the self-retry; the hourly tick still resumes it. | `300000` |
| `SEARCH_INDEXER_GATEWAY_API_KEY_FILE` | File holding the runtime-issued history read credential. Mount its directory read only. | `<stateDir>/service-credentials/search-indexer-history-read.token` |
| `SEARCH_INDEXER_GATEWAY_HEALTH_URL` | Health endpoint to wait on before the first sweep. Without it a fixed startup delay is used. | unset |
| `SEARCH_INDEXER_GATEWAY_REQUEST_TIMEOUT_MS` | Request timeout against the runtime. | `30000` |
| `SEARCH_INDEXER_GATEWAY_URL` | Runtime endpoint it reads history from. | loopback on the runtime port |
| `SEARCH_INDEXER_HOME_DIR` | The runtime user's home, not this service's own. Carries a further skill root at `<home>/.agents/skills`. Required. |  |
| `SEARCH_INDEXER_LOG_LEVEL` | One of `debug`, `info`, `warn`, `error`. | `info` |
| `SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME` | The runtime's config home, which is where the skills trees live. A different directory from the state dir on every container deploy. Required. |  |
| `SEARCH_INDEXER_PLAYER_ONE_CONFIG_PATH` | Config file it reads. Required. |  |
| `SEARCH_INDEXER_PLAYER_ONE_STATE_DIR` | State directory it reads. Required. |  |
| `SEARCH_INDEXER_PLUGIN_DB_PATH` | Orchestration database it reads. Required. |  |
| `SEARCH_INDEXER_PORT` | HTTP port. | `4318` |
| `SEARCH_INDEXER_REINDEX_INTERVAL_MS` | Delta reconciliation cadence. | `3600000` |
| `SEARCH_INDEXER_SESSION_PACE_MS` | Pause between sessions during a sweep, to keep the box responsive. | `25` |
| `SEARCH_INDEXER_WORKSPACE_BASE_PATH` | Workspace root it reads. Required. |  |

### Voice bot

The voice service is Python and reads its whole configuration from the environment in `services/voice-bot/src/voice_bot/config.py`, which also loads a `.env` beside the service without overriding anything already set. It accepts the runtime listener token under both spellings.

| Name | Meaning | Default |
| --- | --- | --- |
| `PLAYER_ONE_GATEWAY_TOKEN` | Runtime listener token, used as the chat API key when none is set. | unset |
| `PLAYER_ONE_GATEWAY_TOKEN` | Legacy spelling of the same token. | unset |
| `VOICE_AUTH_MODE` | What a failed caller check does: `off` skips the checks, `warn` logs a `voice-auth would refuse` line and refuses nothing, `enforce` refuses. See [Voice](../subsystems/voice.md). | `warn` |
| `VOICE_AUTH_SECRET` | Shared secret for session authentication. Must match the runtime. | unset |
| `VOICE_BOOT_MODE` | Boot mode. `live` starts the pipeline. | `live` |
| `VOICE_BOT_HOST` | Bind address. | `0.0.0.0` |
| `VOICE_BOT_LOG_LEVEL` | Log level. | `info` |
| `VOICE_BOT_LOG_PATH` | Log file. | unset |
| `VOICE_BOT_PORT` | Bind port. | `7860` |
| `VOICE_CHAT_API_BASE_URL` | Chat endpoint. | `http://gateway:18789/v1` |
| `VOICE_CHAT_API_KEY` | Key for that endpoint. Falls back to the listener token. | unset |
| `VOICE_CHAT_DEFAULT_MODEL` | Model, only used against a plain OpenAI-compatible endpoint. Against the runtime the Model Router picks per turn, so setting it overrides the operator's voice route. | unset |
| `VOICE_CHAT_TARGET` | What the voice pipeline talks to. `openclaw` is accepted as an alias of the same target. | `easy` |
| `VOICE_DEFAULT_AGENT_ID` | Agent a call is routed to. | `main` |
| `VOICE_DEFAULT_LLM_MODEL` | Conversation model. | unset |
| `VOICE_DEFAULT_LLM_PROVIDER` | Provider family for the conversation model. | `openai-compatible` |
| `VOICE_DEFAULT_STT_LANGUAGE` | Speech to text language. | `en` |
| `VOICE_DEFAULT_STT_MODEL` | Speech to text model. | `scribe_v2_realtime` |
| `VOICE_DEFAULT_STT_PROVIDER` | Speech to text provider. | `elevenlabs` |
| `VOICE_DEFAULT_TTS_INSTRUCTIONS` | Delivery instructions for the voice. | unset |
| `VOICE_DEFAULT_TTS_MODEL` | Text to speech model. | `eleven_flash_v2_5` |
| `VOICE_DEFAULT_TTS_PROVIDER` | Text to speech provider. | `elevenlabs` |
| `VOICE_DEFAULT_TTS_VOICE_ID` | Voice. | unset |
| `VOICE_STT_API_KEY` | Key for the speech to text provider. | unset |
| `VOICE_STT_BASE_URL` | Endpoint for the speech to text provider. | unset |
| `VOICE_TTS_API_KEY` | Key for the text to speech provider. | unset |
| `VOICE_TTS_BASE_URL` | Endpoint for the text to speech provider. | unset |

### Vault

The vault broker reads no environment variables. It is configured entirely by command line flags: `--control-socket`, `--data-socket`, `--gateway-uid` and `--authorization-timeout` on `broker`, `--control-socket` and `--timeout` on `health` (`services/vault/internal/app/run.go`). Deliberate: the broker runs under its own user, and an environment it does not read is an environment that cannot leak into it. The runtime side of the vault is configured by the `PLAYER_ONE_VAULT_*` variables above.

## Container and compose

The tenant image sets these in `Dockerfile`. A self-hoster overrides an `ARG` at build time with `--build-arg` and an `ENV` at run time in the container environment. The names that point language toolchains at one writable tree are set so that the agent can install a tool without writing outside the state volume.

| Name | Kind | Value in the image |
| --- | --- | --- |
| `CLAW_SHA` | ARG | pinned in the Dockerfile |
| `PLAYER_ONE_VAULT_SHA` | ARG | `latest` |
| `BUILD_COMMIT` | ARG | `unknown` |
| `BUILD_VERSION` | ARG | `0.0.0` |
| `PLAYER_ONE_EXTENSIONS` | ARG | empty |
| `RUNTIME_NODE_IMAGE` | ARG | pinned in the Dockerfile |
| `PATH` | ENV | `/root/.bun/bin:${PATH}` |
| `DO_NOT_TRACK` | ENV | `1` |
| `CHROME_HEADLESS_SHELL_VERSION` | ARG | `151.0.7922.47` |
| `PLAYWRIGHT_CORE_VERSION` | ARG | `1.61.1` |
| `PLAYWRIGHT_BROWSERS_PATH` | ENV | `/home/node/.cache/ms-playwright` |
| `COREPACK_HOME` | ENV | `/usr/local/share/corepack` |
| `PLAYER_ONE_BUNDLED_PLUGINS_DIR` | ENV | `/app/dist/extensions` |
| `PLAYER_ONE_STATE_DIR` | ENV | `/data/state` |
| `HOME` | ENV | `/home/node` |
| `NODE_ENV` | ENV | `production` |
| `MALLOC_ARENA_MAX` | ENV | `2` |
| `MALLOC_TRIM_THRESHOLD_` | ENV | `131072` |
| `MALLOC_MMAP_THRESHOLD_` | ENV | `131072` |
| `DISABLE_TELEMETRY` | ENV | `1` |
| `DISABLE_ERROR_REPORTING` | ENV | `1` |
| `PLAYER_ONE_TOOLS` | ENV | `/data/state/tools` |
| `TOOLBOX_DIR` | ENV | `${PLAYER_ONE_TOOLS}` |
| `NPM_CONFIG_PREFIX` | ENV | `${PLAYER_ONE_TOOLS}/npm` |
| `NPM_CONFIG_CACHE` | ENV | `${PLAYER_ONE_TOOLS}/npm-cache` |
| `PIP_TARGET` | ENV | `${PLAYER_ONE_TOOLS}/pip` |
| `PYTHONPATH` | ENV | `${PLAYER_ONE_TOOLS}/pip` |
| `PIP_CACHE_DIR` | ENV | `${PLAYER_ONE_TOOLS}/pip-cache` |
| `PIPX_HOME` | ENV | `${PLAYER_ONE_TOOLS}/pipx` |
| `PIPX_BIN_DIR` | ENV | `${PLAYER_ONE_TOOLS}/bin` |
| `CARGO_HOME` | ENV | `${PLAYER_ONE_TOOLS}/cargo` |
| `RUSTUP_HOME` | ENV | `${PLAYER_ONE_TOOLS}/rustup` |
| `GOPATH` | ENV | `${PLAYER_ONE_TOOLS}/go` |
| `GOBIN` | ENV | `${PLAYER_ONE_TOOLS}/bin` |
| `UV_TOOL_DIR` | ENV | `${PLAYER_ONE_TOOLS}/uv/tools` |
| `UV_TOOL_BIN_DIR` | ENV | `${PLAYER_ONE_TOOLS}/bin` |
| `UV_PYTHON_INSTALL_DIR` | ENV | `${PLAYER_ONE_TOOLS}/uv/python` |
| `UV_CACHE_DIR` | ENV | `${PLAYER_ONE_TOOLS}/uv/cache` |
| `PNPM_HOME` | ENV | `${PLAYER_ONE_TOOLS}/pnpm` |
| `YARN_GLOBAL_FOLDER` | ENV | `${PLAYER_ONE_TOOLS}/yarn` |
| `YARN_CACHE_FOLDER` | ENV | `${PLAYER_ONE_TOOLS}/yarn/cache` |
| `FLOWDOWN_CLI_PATH` | ENV | `/app/flowdown/runtime/cli/flowdown.mjs` |
| `GOOGLE_WORKSPACE_CLI_CONFIG_DIR` | ENV | `/data/state/gws` |
| `GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND` | ENV | `file` |

`ops/deploy/docker-compose.yml` is the reference deployment and shows which variable each service is given. The keys it sets, by service:

- **fold.** `ADMIN_API_KEY`, `ADMIN_BOOTSTRAP_TOKEN`, `DATABASE_PATH`, `FILE_WATCHER_ENABLED`, `LLM_PROVIDER_PLAYER_ONE_API_KEY`, `LLM_PROVIDER_PLAYER_ONE_BASE_URL`, `LLM_PROVIDER_PLAYER_ONE_MODEL`, `LLM_PROVIDER_PLAYER_ONE_PRIORITY`, `LLM_PROVIDER_PLAYER_ONE_TYPE`, `OPENROUTER_API_KEY`, `OPENROUTER_LLM_ENABLED`, `PORT`, `QDRANT_URL`.
- **runtime.** `BRAVE_API_KEY`, `DISCORD_BOT_TOKEN`, `DROPBOX_CLIENT_ID`, `DROPBOX_CLIENT_SECRET`, `PLAYER_ONE_ADMIN_API_URL`, `PLAYER_ONE_ADMIN_INSTANCE_TOKEN`, `PLAYER_ONE_GATEWAY_TOKEN`, `PLAYER_ONE_GATEWAY_URL`, `PLAYER_ONE_INTERNAL_SECRET`, `PLAYER_ONE_PUBLIC_URL`, `PLAYER_ONE_SEED_PASSWORD`, `PLAYER_ONE_SEED_USERNAME`, `PLAYER_ONE_STATE_DIR`, `PLAYER_ONE_VAULT_AUTO_INIT`, `PLAYER_ONE_VAULT_KEY_FILE`, `ELEVENLABS_API_KEY`, `FOLD_TOKEN`, `FOLD_URL`, `FOLD_WORKSPACE_PREFIX`, `GDRIVE_CLIENT_ID`, `GDRIVE_CLIENT_SECRET`, `HOME`, `OPENAI_API_KEY`, `RELAY_CALLBACK_URL`, `RELAY_SECRET`, `SEARCH_INDEXER_API_KEY`, `SEARCH_INDEXER_URL`, `SLACK_APP_TOKEN`, `SLACK_BOT_TOKEN`, `TELEGRAM_BOT_TOKEN`, `VOICE_AUTH_SECRET`, `VOICE_BOT_PUBLIC_URL`, `VOICE_BOT_URL`.
- **qdrant.** `QDRANT__TELEMETRY_DISABLED`.
- **search-indexer.** `SEARCH_INDEXER_API_KEY`, `SEARCH_INDEXER_DB_PATH`, `SEARCH_INDEXER_GATEWAY_API_KEY_FILE`, `SEARCH_INDEXER_GATEWAY_HEALTH_URL`, `SEARCH_INDEXER_GATEWAY_URL`, `SEARCH_INDEXER_HOME_DIR`, `SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME`, `SEARCH_INDEXER_PLAYER_ONE_CONFIG_PATH`, `SEARCH_INDEXER_PLAYER_ONE_STATE_DIR`, `SEARCH_INDEXER_PLUGIN_DB_PATH`, `SEARCH_INDEXER_PORT`, `SEARCH_INDEXER_WORKSPACE_BASE_PATH`.

The `ui` service in the same file takes `VITE_SITE_URL`, `VITE_AUTH_MODE` and `VITE_ENABLE_DEVELOPMENT` as build arguments rather than environment, because Vite inlines them.

`ops/deploy/start.sh` runs before the runtime in that image. It fills the compatibility listener, seed credential and control API names from their older spellings, maps every canon pair in both directions from the same table, and classifies the vault installation profile before anything writes persistent state. Its mapping block is pinned to the canon table by `runtime/src/canon/start-sh-env-mapping.test.ts`, so the two sets cannot drift. An absent name stays absent, and an empty value is never exported.

Those older spellings are a second compatibility set, separate from the `OPENCLAW_` pairs and narrower: `SIDECAR_INTERNAL_SECRET`, `SIDECAR_SEED_USERNAME`, `SIDECAR_SEED_PASSWORD`, `SIDECAR_GATEWAY_URL`, `SIDECAR_PUBLIC_PORT`, `SIDECAR_INTERNAL_PORT`, `SIDECAR_GATEWAY_INTERNAL_URL`, `SIDECAR_ADMIN_API_URL`, `SIDECAR_INSTANCE_TOKEN` and `SIDECAR_ADMIN_INSTANCE_TOKEN`, each also accepted in the `Sidecar__` form and its upper-case variants. They are read in `runtime/src/gateway/easy-auth-service.ts` and `runtime/src/vault/platform-credential-env.ts`. Nothing new should set them.

## Related

- [Configuration](../runtime/configuration.md)
- [Configuration keys](configuration.md)
- [The canon: one owner per fact](../runtime/canon.md)
- [Anatomy of a tenant installation](../architecture/tenant-instance.md)
- [Models, providers and routing](../subsystems/models.md)
- [Vault](../subsystems/vault.md)
- [Voice](../subsystems/voice.md)
- [Services](../services/README.md)
- [Web UI architecture](../ui/README.md)
- [Self-hosting](../operate/self-hosting.md)
- [Health endpoints](health.md)
