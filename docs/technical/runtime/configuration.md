# Configuration

This page explains where a Player One installation keeps its configuration and how it is changed. The customer view is [Your installation](https://docs.1p.dev/parts/your-installation/).

Configuration is one JSON5 document plus the environment around it. The runtime validates that document against a strict schema on every load, so a single unknown key or out-of-range enum value stops it starting. Every supported write path therefore goes through one transaction that validates the candidate before it touches the live file, takes a backup, and replaces the file atomically under a lock.

Setup is agent first. The normal way to change a setting is to ask the assistant, which calls the same runtime methods the Admin pages call. This page covers where the file lives, how it loads, who may write it and what happens when they do. The full key list is on [Configuration keys](../reference/configuration.md) and is not repeated here.

## Two roots, resolved separately

Player One keeps two roots on purpose, and they coincide only on a single-machine install.

| Root | What it is | What it holds |
|---|---|---|
| State directory | `PLAYER_ONE_STATE_DIR` when set, else `~/.1p` | The live config file, `agents/<id>/` (registration, sessions, transcripts), `credentials/`, `logs/`, the databases (`providers.db`, `routing.db`, the session stores) and `.env` |
| Config home | `~/.1p` under the effective home (`PLAYER_ONE_HOME`, else `HOME`) | `workspaces/`, the synced `skills/` and `custom-skills/`, skill data, agent templates, extensions, and the canonical auth store at `agents/default/agent` |

Neither root is derived from the other. On a container deployment the state directory is a mounted volume and the config home is under the process home, so a path that resolves correctly on one layout proves nothing about the other. Two production incidents came from exactly that: a component that resolved the home directory where the runtime read `PLAYER_ONE_STATE_DIR` put its database in a different tree, and a same-named config file written under a config home was never read by anything.

`runtime/src/canon/config-path.ts` owns the config-location vocabulary and the resolution algorithm. `runtime/src/canon/paths.ts` owns everything hanging off the two roots and exports the resolvers every caller uses: `resolvePlayerOneStateDir`, `playerOneStatePath`, `resolvePlayerOneConfigPath`, `resolvePlayerOneConfigHome`, `playerOneConfigHomePath`, `resolvePlayerOneAgentsDir`, `resolvePlayerOneWorkspacesDir`, `playerOneWorkspaceDir`, `resolvePlayerOneCustomSkillsDir` and `toFoldPath`. `runtime/src/config/paths.ts` re-exports the same functions and adds the process-lifecycle conveniences. Plugin and extension code takes them from the `player-one/plugin-sdk/state-paths` seam. Nothing calls `os.homedir()` for a platform path and nothing writes a literal home path or `<stateDir>/...`; the reasoning is on [The canon: one owner per fact](canon.md).

## The config file

The live file is `<stateDir>/1p.json`, unless `PLAYER_ONE_CONFIG_PATH` names another. `1p config file` prints the active path, and it is also in the System paths block of an agent's system prompt.

The format is JSON5, so comments and trailing commas are accepted, and `$schema` is allowed at the root for editor completion. Loading runs in this order.

1. `<stateDir>/.env` is read, without overriding a variable already set. A `.env` in the working directory is never read (below).
2. The file is read and parsed as JSON5.
3. `$include` directives are resolved. The value is a path or an array of paths relative to the including file. Includes must stay inside the config file's real directory, must be regular files without hardlinks, are capped at 2 MiB each and 10 levels deep, and a circular chain is refused by name.
4. `${VAR}` references in string values are substituted from the process environment. Only uppercase names match, `$${VAR}` escapes to a literal, and a missing variable is logged as a warning with its config path while the placeholder is left in place.
5. The result is validated. Every object in `runtime/src/config/zod-schema.ts` is `.strict()`, so an unknown key fails the whole load, and enums are closed. Plugin sections under `plugins.entries.<id>.config` are validated against the schema that plugin registered.
6. Per-agent files at `<stateDir>/agents/<id>/agent.json` are composed into `agents.list`.
7. Defaults and normalisation are applied (models, sessions, logging, messages, compaction, sentry, agent defaults, path normalisation).
8. `env.vars` is applied to the process environment for names that are not already set.

Boot is the one place where a schema failure is survivable. `runtime/src/config/boot-sanitize.ts` strips only the paths that fail their own schema, re-validates, and lets the runtime start on the remainder in a logged degraded mode, recording `sanitized` and the `droppedPaths` list; it refuses to drop an `$include` or a prototype key and falls back to the fatal path instead. If the file will not parse at all, `runtime/src/config/io-recovery.ts` walks the `.bak` ring newest first, restores the first copy that parses, keeps the original as `<config>.broken.<timestamp>` and appends a record to `config-recovery.log`. Recovery is a destructive write, so only the runtime boot opts into it: a read-only CLI command reports the invalid config and leaves the file alone. Write validation is never sanitised.

## Top-level sections

The document type is `PlayerOneConfig` in `runtime/src/config/types.player-one.ts`, assembled from the `types.*.ts` modules beside it. Each section has a shipped `config-*` skill that an agent loads before writing it.

| Section | Governs | Changed by |
|---|---|---|
| `meta`, `wizard` | Provenance stamps: last version and timestamp that wrote the file, last setup run | System managed; never hand-edited |
| `auth` | Provider auth profile ordering and billing-failure cooldowns | `config-auth`; accounts themselves on Admin > Accounts (`/admin/accounts`) |
| `agents` | The agent roster: `agents.default`, `agents.defaults`, `agents.list[]`, identity, workspace, sandbox, runtime mode | `config-agents`; see [Agents and Forge](../subsystems/agents.md) |
| `bindings` | Routing rules mapping an inbound channel, peer or account to one agent | `config-bindings` |
| `tools` | Global and per-agent tool policy: `deny`, `allow`, `alsoAllow`, profiles, exec policy, subagents | `config-tools`; see [Tools and tool policy](tools.md) |
| `channels` | Per-provider messaging and email connections | `config-channels`; Admin > Communications (`/admin/connections`) |
| `models` | The provider catalogue and model definitions still expressed in config | `config-models`; see [Models, providers and routing](../subsystems/models.md) |
| `gateway` | The runtime's own listener: bind, port, TLS, auth mode, Control UI origins, HTTP endpoints, nodes, push, reload mode | `config-gateway`; the most dangerous section to edit |
| `secrets` | External secret providers and the `SecretRef` contract | `config-secrets`; see [Vault](../subsystems/vault.md) |
| `skills` | Bundled-skill allowlist, discovery directories, watcher and load limits, per-skill `entries.*` | `config-skills`; see [Skills mechanism](skills.md) |
| `plugins` | Extension enablement, allow and deny lists, load paths, per-plugin config payloads | `config-plugins`; see [Plugin SDK and extensions](plugins-and-extensions.md) |
| `session`, `commands`, `messages`, `approvals` | Session scope and reset policy, chat commands, message envelope and queue, exec approval routing | `config-session-commands` |
| `audio`, `talk`, `broadcast` | Transcription, spoken replies, voice mode and broadcast fan-out | `config-audio-talk` |
| `hooks` | Channel and event hooks, mail push subscriptions, handler modules loaded from disk | `config-hooks` |
| `memory`, `mcp`, `acp` | Memory backend, MCP server definitions, ACP runtime and dispatch | `config-memory-mcp-acp` |
| `signedRequests` | Services this instance signs HTTP requests to with its own identity; operator-only, agents' writes are refused | Admin > Communications > MCP > Signed connections; see [Signed requests](../subsystems/signed-requests.md) |
| `browser`, `media`, `nodeHost` | Browser launch and profile routing, fetch policy, inbound media retention, node host and browser proxy | `config-browser` |
| `logging`, `diagnostics` | Log level and style, redaction patterns, trace export, diagnostic flags | `config-logging-diag` |
| `env`, `ui`, `web`, `canvasHost`, `discovery`, `cron`, `update`, `cli` | Environment injection, UI accent and assistant display, web and hosted-page surfaces, discovery, scheduled jobs, update channel, CLI behaviour | `config-misc` |

Three things people expect to find in this file and will not. Provider connections live in the runtime-owned store at `<stateDir>/providers.db`, with key material in the vault, and are overlaid into `models.providers` for older readers. Model routing lives in `<stateDir>/routing.db` and is changed with the `routing` tool. Agents live in per-agent files by default: `agents.list` is absent from the on-disk document unless `PLAYER_ONE_AGENT_FILES` is set to an older mode, which exists only as an emergency override.

## Changing configuration

| Surface | Used by | What happens |
|---|---|---|
| Asking the assistant | The normal path | The `site_admin` tool (`update_config`, `update_agent`, `batch`) validates the candidate, takes the config lock, snapshots a backup, rewrites atomically and returns the diff. For a deletion it uses the runtime's `config.patch` instead |
| Admin pages | The operator | `config.get`, then `config.patch` carrying `acknowledged_skills_loaded: true` and the `baseHash` from that read |
| `1p config get`, `set`, `unset`, `file`, `validate` | Someone with a shell on the host | Path-addressed reads and writes through the same transaction. `1p config set --dry-run` validates without writing, and `unset` prunes parents the removal emptied |
| `config.set`, `config.apply`, `config.patch` over the protocol | Integrators | `set` and `apply` take a whole document, `patch` takes a root merge patch |
| Editing the file while the runtime is running | Never | Blocked for agents, unsafe for anyone; see below |

Four rules apply to every control-plane write, whichever surface reaches it.

- **The acknowledgement flag.** `config.set`, `config.patch` and `config.apply` are refused unless the parameters include `acknowledged_skills_loaded: true`. The refusal names the skills to load first. The Admin pages set it on the operator's behalf because that path is human supervised.
- **The base hash.** The parameters must carry a `baseHash` matching the current snapshot, or the call is refused with `config changed since last load; re-run config.get and retry`. A write that loses this race has changed nothing, and the correct response is to re-read and re-derive rather than to write the same document again.
- **The rate limit.** `config.apply`, `config.patch` and `update.run` share a budget of 10 requests per 60 seconds, keyed by device id and client IP. The refusal is retryable and carries `retryAfterMs`.
- **Merge semantics differ by surface.** `config.patch` and `config.apply` apply `raw` as an RFC 7386 merge patch at the config root, so `null` deletes and there is no path parameter. `site_admin update_config` merges key by key into one section and ignores nulls, so it cannot delete a key; removing a whole channel or a direct child of a section needs the merge patch.

After a successful write the changed paths decide what happens next, through `runtime/src/gateway/config-reload-plan.ts`. Hot paths (models, providers, hooks, several channel settings) are applied in process, the model and provider caches are flushed and a `config.changed` event is broadcast so open pages refetch. Anything else schedules a restart of the runtime with a sentinel recording why. A patch that changes nothing is acknowledged without a write or a restart.

**What a write answers with.** `config.patch` and `config.apply` answer with `changes` (each changed key path with its value before and after, values over 200 characters cut, at most 100 changes, `changeCount` the full count), the file's new `hash` for the next write, and `restart` (scheduled, hot or a no-op), beside the redacted config the pages have always been sent. The changes are `diffConfig` (`runtime/src/agents/tools/config-diff.ts`) over the two configs redacted, with the agent roster keyed by id and the writer's `meta` stamp left out; a secret that changed is named with both sides redacted (`runtime/src/gateway/server-methods/config-write-changes.ts`). An agent's tool result carries only these, never the config (`runtime/src/agents/tools/config-tool-results.ts`): one `config.patch` result once put about 115k tokens of every agent's tool list into the calling chat (25 Nov 2026). The `gateway` tool's `config.get` with no path answers with the hash, validity and issues, and the config whole only while it is under 16,000 JSON characters (about 4k tokens); a larger config, or a larger value at a path, comes back as an outline of its keys, their sizes and, for a list of entries with ids, the ids, to read again with a narrower path.

### Why not a direct file edit

The document is one file that several writers share, and the running process holds a validated snapshot of it in memory.

- A partial rewrite loses everything the writer did not remember. The result is valid JSON and a different configuration, and parts of the system quietly stop working.
- A shorter write over a longer file with a tool that does not truncate leaves the previous content's tail after the closing brace. Neither failure is caught by schema validation, because the schema only sees what survived the write.
- A raw disk write is invisible to the running process until it restarts, and is overwritten by the next write that goes through the transaction.

The transaction in `runtime/src/config/io.ts` and `runtime/src/config/write-transaction.ts` owns the in-process FIFO, the cross-process lease, the compare-and-set baseline, validation, per-agent file staging, atomic replacement, the backup ring and the in-process refresh. Callers that hold a mutator rather than a write snapshot use `mutateConfigFile` from `runtime/src/config/mutate.ts`, which is also what plugin code takes from the `player-one/plugin-sdk/config-runtime` seam.

A writer takes its place in the in-process queue in the call itself, so the queue is first in, first out in call order (`withConfigWriteLease` in `write-transaction.ts`). Across processes the lease is a heartbeat-refreshed owner file beside the config, `<config>.write-lock` (`runtime/src/plugin-sdk/file-lock.ts`), reclaimed only when its owner is provably dead: a gone process on this host, or eight missed heartbeats from an owner on another host. A writer that names no wait of its own gives up after fifteen seconds (`DEFAULT_LOCK_TIMEOUT_MS`), and one refused in the queue is told who held the lock and for how long. Only the commit happens under the lock: the in-process refresh, which activates secrets and applies channel changes, runs after the release, still in commit order, and a refresh failure reaches the caller as written but not live (#879). At boot, `config-lock:sweep-candidates` removes the candidate files an acquirer killed mid-acquire left behind, again only when their owner is provably dead, and boot writers that usually have nothing to do check on an unlocked read first (`nothingToWrite` in `mutate.ts`), so on the common path they never queue for the lock.

Agents are blocked at the tool layer. `runtime/src/gateway/player-one-registrations/tool-deny.ts` registers a `before_tool_call` guard that intercepts `edit`, `write`, `workspace_write_file` and `workspace_edit_file` when the target path names a config file, and returns an error naming `site_admin` instead. It takes the filename from the canon (`1p.json`) and matches it only where it starts a path segment, so the rotated `1p.json.bak` is guarded and a workspace file that merely ends in the name is not. The same hook refuses any file-tool change to the permission files, and under a permission mode `exec` refuses a shell line that writes the config or one of them, while reads pass; see [Permission modes and command approvals](tools.md#permission-modes-and-command-approvals).

### Backups and the audit trail

- Before each write the `.bak` ring rotates: `<config>.bak` through `<config>.bak.4`, five generations deep. Depth is measured in writes, and a busy night of restarts can push every good copy off the end.
- Once per calendar day the file is also copied to `<config>.good.<YYYY-MM-DD>`. Retention is every day for 5 days, then the newest in each of the last 4 weeks, then the newest in each of the last 12 months.
- Every write appends a JSON line to `<stateDir>/logs/config-audit.jsonl`: the actor, the changed paths, hashes and byte sizes before and after, and any suspicious reasons. A size drop of more than half, a missing `meta` block before the write, or a removed `gateway.mode` each raise one.
- Every write stamps `meta.lastTouchedAt` and `meta.lastTouchedVersion`. A config touched for a test cannot be returned byte for byte identical, and the stamp should not be faked back.

## Environment

Three variables are read by the path resolver itself, so they work on any layout with no boot script involved. Each is trimmed, `~`-expanded and resolved.

| Variable | Effect |
|---|---|
| `PLAYER_ONE_STATE_DIR` | Overrides the state directory outright |
| `PLAYER_ONE_CONFIG_PATH` | Overrides the live config file path outright |
| `PLAYER_ONE_HOME` | Overrides the effective home the config home hangs off |

Everything else that a deployment sets is read directly under its `PLAYER_ONE_*` name at the place that uses it. The complete list is on [Environment variables](../reference/environment.md).

Values can also come from files and from the config itself, in this precedence.

1. The process environment as the runtime was started.
2. `<stateDir>/.env`, loaded without overriding anything already set. `readStateDirDotEnvVars` reads the same file when the installer embeds variables into a service unit, normalising the keys and dropping names that are unsafe to persist.
3. `env.vars` in the config, plus bare string keys directly under `env`. These fill only names that are not already set, and a value still holding an unresolved `${VAR}` is skipped rather than written literally.

Some names are the host's alone, because an agent can write the config's env block (`update_config`) and a skill's `skills.entries.<skill>.env`, and both reach the gateway's own process environment. Both refuse the TLS, proxy and extra proxy-host switches (`isOutboundTrustEnvVarName`, including `PLAYER_ONE_EXTRA_PROXY_HOSTS`), the development and test fixture switches (`isFixtureProviderEnvVarName`, covering `PLAYER_ONE_DEV_FAKE_*`, every `PLAYER_ONE_TEST_*` name such as `PLAYER_ONE_TEST_HARNESS_PROVIDER`, `PLAYER_ONE_TEST_ROUTING_DB` and `PLAYER_ONE_TEST_FAST`, and `PLAYER_ONE_A2A_TEST_*`), the AWS endpoint and signing switches, the names that say where the runtime keeps its state, config and credentials, which code it loads and which programs it runs (`runtime/src/infra/runtime-location-env.ts`), and the variables that steer the programs the gateway spawns, such as git, python3 and the package managers (`runtime/src/infra/child-program-env.ts`). That is every name in the runtime's own namespaces (`PLAYER_ONE_`, `FLOWDOWN_`, `WORKSPACE_SYNC_` and the older `EASY_` and `OPENCLAW_`) that ends in a path suffix such as `_PATH`, `_DIR`, `_FILE`, `_HOME` or `_BIN`, so `PLAYER_ONE_STATE_DIR`, `PLAYER_ONE_SOFFICE_PATH` and `FLOWDOWN_CLI_PATH` alike, plus a list of the names that rule cannot see: `HOME` and its fallbacks, `PLAYER_ONE_PROFILE`, `PLAYER_ONE_SHELL`, the debug captures (`PLAYER_ONE_ANTHROPIC_PAYLOAD_LOG`, `PLAYER_ONE_RAW_STREAM`, `PLAYER_ONE_CACHE_TRACE`), `TMPDIR`, the browser, Homebrew and Node version-manager locations, and where `codex`, `gws`, `rclone` and ClawHub keep their credentials. The AWS names are every endpoint override, `AWS_BEDROCK_SKIP_AUTH`, and where the SDK finds profiles and credentials (`AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE`, the container, instance-metadata and web-identity sources). A skill's env may set exactly one of them, `AWS_ENDPOINT_URL_S3`, so an S3-compatible skill uses that; the config refuses it too. A refused name in the config is skipped and logged once (`evt=config-env-var-refused`), never with its value. The state dir whose `.env` is read is also fixed when the process starts, so moving `PLAYER_ONE_STATE_DIR` later does not move the file. The fixture switches are also never taken from `<stateDir>/.env`, at boot or on a later config read, nor copied from it into a service unit at install, and each refused name is logged once (`evt=state-dir-dotenv-var-refused`), never with its value: set them in the process or service unit environment.

Neither the gateway nor the CLI reads a `.env` in the working directory. The working directory is `/app` in the container, which the gateway's own user owns, and the service user's home on a host; an agent can write a file in either, and builds before the #14 security review copied that file into the gateway's environment on every config read, proxy and TLS switches included. A value that used to live in a `.env` beside a checkout belongs in `<stateDir>/.env` or the shell. The state dir's file is protected from agent file tools, and so is `<cwd>/.env`.

`env.shellEnv.enabled` opts into importing missing secrets from a login shell, with `timeoutMs` defaulting to 15000. It is off unless asked for.

### Credentials and secrets

Secrets are never written into the config as raw strings. The value is a `SecretRef` of the shape `{source, provider, id}`, where `source` is one of `vault`, `env`, `file` or `exec`; the native form is `{source: "vault", provider: "player-one", id}` and the material sits in the encrypted store described on [Vault](../subsystems/vault.md). `config.get` redacts before it answers, and a redacted value sent back in a patch is restored from the snapshot rather than persisted as the redaction.

Credential roots are not one interchangeable directory. `resolveCredentialLayout` in `runtime/src/config/credential-paths.ts` returns `<stateDir>/credentials`, the OAuth directory (overridable, otherwise the same place), and the historical `<configHome>/credentials` with its `user-prompt` namespace below it. A managed deployment can split these across different mounts, so callers name the one they mean or walk `allCredentialDirs`.

## Checking a configuration

- `1p config validate` validates the current document against the schema without starting the runtime. `1p config file` prints the active path.
- `1p doctor` is disabled. Its checks and repairs assumed a self-hosted single-machine install and rewrote config, service units, scheduled-job storage and the state layout on that assumption, which on any other layout can build a second state tree beside the live one. The command stays registered so it reports why rather than looking like a broken install.
- The one thing `1p doctor` still runs is read-only: the stray state file listing from `runtime/src/config/stray-state-files.ts`. It compares the two roots against the layout and reports four kinds of finding: a zero-byte `.db` at a root that is more than an hour old, a config file or a member of its backup ring under a config home that is not the state directory, a non-empty `.db` in the same position, and `team-orchestration.db` or `plugin.db` at the state root. Each line carries the reason. It lists and never deletes, because tenant and host state is not a code path's to remove.
- `pnpm config:strip-unknown` removes keys the schema does not recognise. It was deliberately kept as a script when the doctor command was disabled.
- A check configured not to warn is not a check that passed. Before reading a clean report as an all-clear, confirm the check covers the thing being asked about; several capability rows switch their own warnings off.

The procedure for changing configuration on a running installation, including what `1p security audit --fix` will change beyond the finding you came for, lives in the `config-safety` dev-skill.

## Related

- [Runtime overview](README.md)
- [The canon: one owner per fact](canon.md)
- [Tools and tool policy](tools.md)
- [Skills mechanism](skills.md)
- [Plugin SDK and extensions](plugins-and-extensions.md)
- [Configuration keys](../reference/configuration.md)
- [Environment variables](../reference/environment.md)
- [Anatomy of a tenant installation](../architecture/tenant-instance.md)
- [Models, providers and routing](../subsystems/models.md)
- [Vault](../subsystems/vault.md)
- [Self-hosting](../operate/self-hosting.md)
- [Your installation](https://docs.1p.dev/parts/your-installation/)
