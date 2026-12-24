# Anatomy of a tenant installation

This page explains what is inside [Your installation](https://docs.1p.dev/parts/your-installation/).

One installation is one customer's whole copy of Player One: a runtime process, a handful of companion services, and two directory trees that hold everything the customer owns. There is no shared database behind it and no central store any of it is derived from. Copy the two trees and you have moved the installation.

## Two roots, not one

Player One keeps state in two roots. They are the same directory on bare metal and different mounts in a container, which is why a path that behaves correctly on a laptop proves nothing about a hosted deployment.

**The state directory** holds mutable runtime state: the live config file, the databases, per-agent registration and transcripts. `PLAYER_ONE_STATE_DIR` names it, and the container image sets it to `/data/state`. With no override, a fresh install resolves it to `~/.1p`.

**The config home** holds the trees that belong beside a user's home directory: workspaces, the skill trees, the canonical auth store. It sits under the effective home (`PLAYER_ONE_HOME`, else `HOME`), and on a fresh install it is `~/.1p` as well.

Every path into either root comes from one module, `runtime/src/canon/paths.ts`, which delegates the two roots themselves to `runtime/src/canon/config-path.ts`. Nothing else derives a state path from `os.homedir()` or from a literal such as `/data/state`. The rule is enforced because breaking it fails silently: a component that once resolved its database from the home directory, while the runtime read `PLAYER_ONE_STATE_DIR`, wrote that database into a different tree on the container deployment, and nothing errored. Extension code reaches the same resolvers through the plugin SDK export `player-one/plugin-sdk/state-paths`.

## What is in the state directory

Paths below are relative to the state directory. The third column names the function that owns the path; call it rather than joining the name yourself.

| Path | What it holds | Resolved by |
|---|---|---|
| `1p.json` | The live configuration | `resolvePlayerOneConfigPath` |
| `1p.db` | The runtime's own data store: projects, chat folders, connections, queues, migration bookkeeping | `resolvePlayerOneDbPath` |
| `sessions.db` | Session metadata: the authority that maps a session key to its transcript file | `runtime/src/config/sessions/sessions-db.ts` |
| `jobs/orchestration.db` | Jobs, runs, tasks, activities and the session index | `resolveOrchestrationDbPath` |
| `usage.db` | Token and spend accounting, including permanent rollups | `resolveUsageDbPath` |
| `vault.db`, `vault-keys/keyring.json` | Encrypted secrets and the key ring that opens them | `runtime/src/vault/store.ts`, `PLAYER_ONE_VAULT_KEY_FILE` |
| `providers.db` | Connected provider accounts and their operator state | `runtime/src/agents/providers/store.ts` |
| `routing.db` | The model routing order | `runtime/src/agents/routing/store.ts` |
| `team-chat.db` | Team chat threads | `runtime/src/agents/team-chat/thread-store.ts` |
| `journal.db` | The arc journal: the newest 100,000 entries of what sessions did | `resolveJournalDbFilePath` |
| `resource-monitor/history.db` | The machine readings behind Admin > Resources (`/admin/resources`) | `runtime/src/infra/resource-store.ts` |
| `agents/<agentId>/` | Per-agent registration, auth profiles, transcripts and per-agent indexes | `resolvePlayerOneAgentDir` |
| `credentials/` | Channel credentials and the OAuth store | `resolveCredentialLayout`, `resolveOAuthDir` |
| `identity/device.json` | The runtime's own device identity | `runtime/src/infra/canonical-gateway-device.ts` |
| `cron/jobs.json` | Scheduled tasks: schedule, bound agent, session target, payload, delivery | `playerOneStatePath` |
| `operator.json` | Which channel and address reach the operator | `runtime/src/channels/operator/store.ts` |
| `site-mounts.json` | Published directories and supervised applications | `runtime/src/agents/tools/host-site.ts` |
| `config-backups/` | The rolling backup ring for the config file, and the copy of each database taken before its schema migrates, three kept per database | `runtime/src/agents/tools/site-admin.ts`, `runtime/src/player-one-db/pre-migration-copy.ts` |
| `logs/` | Rolling JSONL logs, including `config-audit.jsonl` | `playerOneStatePath` |
| `migrations/` | One-off migration markers, the skills-sync hash and the custom-skills cache | `playerOneStatePath` |
| `runtime-principals/keys/` | Legacy: SSH identities for the per-agent Linux users of the removed identity-separation model; unused since 0.3.206. Nothing in the image writes or reads it any more; older volumes still hold it until it is removed from them | the removed `runtime/scripts/runtime-principal.sh` |
| `flowdown-app-data/` | Data written by applications a flow hosts | `FLOWDOWN_APP_DATA_ROOT`, else `playerOneStatePath` |
| `tools/` | Persistently installed tools, package prefixes and their caches (`$PLAYER_ONE_TOOLS`) | Image environment |
| `.env` | Environment variables the service unit loads at start | `runtime/src/config/state-dir-dotenv.ts` |
| `.trash/` | Data kept aside when an agent is deleted | `playerOneStatePath` |
| `extensions/`, `gateway/tls/` | Installed extensions and runtime TLS material | `resolveConfigDir`, which is the state directory when `PLAYER_ONE_STATE_DIR` is set and the config home otherwise |

## What is in the config home

| Path | What it holds | Resolved by |
|---|---|---|
| `workspaces/<agentId>/` | The conventional workspace root. An existing agent may have registered a custom or shared path, so read an agent's workspace from its registration rather than deriving it | `resolvePlayerOneWorkspacesDir`, `playerOneWorkspaceDir` |
| `custom-skills/` | Skills this installation's agents wrote. Never overwritten by a deploy | `resolvePlayerOneCustomSkillsDir` |
| `skills/`, `skill-data/`, `skills-<role>/` | The bundled skill trees, rewritten from the shipped assets at every boot | `playerOneConfigHomePath` |
| `agents/default/agent/` | The canonical auth store, home-relative whatever the state directory is | `resolvePlayerOneCanonicalAuthDir` |

One agent makes the split concrete. Its registration (`agent.json`), its persona and role (`profile.json`), its auth profiles (`agent/auth-profiles.json`), its transcripts (`sessions/<sessionId>.jsonl`, with `.reset.<timestamp>` and `.deleted.<timestamp>` archives beside them) and its private search index (`qmd/xdg-cache/qmd/index.sqlite`) all sit under the state directory. Its working files sit in a workspace under the config home, and so do its Memory Spaces, which are ordinary folders of Markdown inside that workspace. Memory travels with the workspace; the search index over it does not.

## What runs

1. The runtime, a single Node process. It serves the WebSocket RPC, the compatibility HTTP API under `/api`, the endpoint API under `/v1` and the health and readiness routes (`/health`, `/healthz`, `/ready`, `/readyz`) on port 18789.
2. The web UI, a static single-page application served by its own web server.
3. A reverse proxy in front of both, routing by path prefix.
4. The search indexer, with its own database, which builds the chat search index by reading the runtime's stores.
5. Fold and its vector store, the semantic index over workspace files. The runtime translates every workspace path it sends to Fold through `toFoldPath`, because Fold sees the same directory under a different prefix.
6. Child processes the runtime starts on demand: sandbox containers, the managed browser, and any application registered through the hosting tool.

Voice runs against a separate service the runtime connects out to, which may be shared between installations, so it is not part of the installation's own footprint.

The runtime reports ready only when its boot is done. `/health`, which the image's health check and a container platform's readiness probe read, answers 200 once the model catalogue has loaded and the boot's own steps have closed, waited for up to 60 seconds (#878, v0.3.259). The warm-up mirrors that state to `/tmp/gateway-ready.json` and `/tmp/gateway-ready`, which are diagnostics rather than the contract. Every boot logs a `[boot] phases` line whose seven phases add up to that moment, from process start to the readiness marker; [Health and troubleshooting](../operate/health.md) shows how to read it, and [Health endpoints](../reference/health.md) has the exact shapes.

## Tenant data, cache, and what comes back on its own

| Class | What | If it is lost |
|---|---|---|
| Tenant data | The config file, every `.db` under the state directory, `agents/`, `credentials/`, the vault and its key ring, `identity/`, `workspaces/`, `custom-skills/` | Gone. Nothing recreates it, and the vault database cannot be opened without its key ring. |
| Derived, rebuilt in place | The search indexer database and Fold's vector store | The search indexer rebuilds by itself, at the cost of time. The vectors are rebuilt from the summaries in Fold's own database, at the cost of embedding calls. Fold's database (`fold.db`) is not in this class: it also holds project registrations and memories with no file behind them, and making its summaries again spends model tokens. The retired per-agent memory index files under `<state>/memory/` stay on disk, read by nothing. |
| Written afresh at every boot | `skills/`, `skill-data/` and `skills-<role>/` under the config home | Restored from the shipped assets at the next start. Edits made there do not survive, which is why agent-written skills live in `custom-skills/`. |
| Cache | The package-manager caches under `tools/`, browser caches inside a managed profile | Refetched on next use. |
| Retention-managed | `config-backups/`, rotated logs, `.trash/` | Already superseded or already deleted. Keep the newest few backups regardless of age. A database's copies before a migration (`<database>.pre-v<N>-<time>`) are rotated by the store that took them, three each, and are best left to it: the first copy for a schema is the one that holds the database as the older build left it ([Copies before a schema migration](../subsystems/backup-restore.md#copies-before-a-schema-migration)). |

Two traps sit in that table. Most of `tools/` is installed software rather than cache: the package prefixes, the installed runtimes and the binaries on `PATH` are how the machine keeps what its user installed across restarts, and removing them uninstalls working software. And `usage.db` looks disposable because accounting is best-effort, but its rollups are permanent spend history, so it belongs in backups beside `1p.db`.

## Backing up, moving and deleting

`1p backup create` writes one timestamped archive covering the state directory, the active config file, every credential root and the workspaces. `--dry-run` prints the plan without writing, `--only-config` narrows it to the config file, `--no-include-workspace` leaves the workspaces out, and `--verify` validates the archive it just wrote.

That is a machine-level copy. Admin > Backups (`/admin/backups`) is the other kind: it exports the whole instance, or chosen agents, workspaces, Memory Spaces, flows, jobs, scheduled tasks, contacts and chats, as a portable archive for import elsewhere (make a backup there first: [Before an import](../subsystems/backup-restore.md#before-an-import)). A full backup includes chats; in a project export they are off unless ticked. Credentials are left out or redacted unless the operator includes secrets, which needs a passphrase ([Backup and restore](../subsystems/backup-restore.md)).

Three practical rules follow from the layout. Copy each `.db` with its `-wal` and `-shm` sidecars, or stop the runtime first, because a database copied without its write-ahead log is a database missing its most recent writes. Move both roots or neither, since external systems hold absolute paths into an existing tree. And check for files sitting where the layout says nothing should be before you conclude a tree is complete: `1p doctor` is otherwise disabled, but it still lists stray state files, and the usual finding is a database written into the wrong root by something that resolved its own path.

Agents cannot damage any of this by accident. The protected-path policy in `runtime/src/infra/agent-protected-path.ts` refuses every agent read, write, move and delete against the databases and their sidecars, the agent tree, the credential roots, the vault key material, the identity store, the config backups, the config file itself, the environment files (`<stateDir>/.env` and the gateway's `<cwd>/.env`) the AWS SDK's profiles and credentials (`~/.aws` and any file `AWS_CONFIG_FILE` or `AWS_SHARED_CREDENTIALS_FILE` names), and the per-user configuration of the programs the gateway runs for itself: git, npm, pnpm, yarn, bun, pip, uv, go and Homebrew (`~/.gitconfig`, `~/.git-credentials`, `~/.npmrc`, `~/.yarnrc.yml`, `~/.bunfig.toml`, `~/.pip`, and `git`, `pip`, `uv`, `pnpm`, `go` and `homebrew` under `~/.config`, a host-set `XDG_CONFIG_HOME` and the macOS `~/Library` equivalents, `runtime/src/infra/tool-config-paths.ts`), whatever the request looks like. An agent's file tools can no longer edit those per-user files; a command an agent runs (`git config --global`, `npm config set`) still can, since the file policy governs the tools, not the shell. Workspace files stay writable, which is the point of the split.

## Related

- [Configuration](../runtime/configuration.md)
- [The canon: one owner per fact](../runtime/canon.md)
- [Backup and restore](../subsystems/backup-restore.md)
- [Workspaces and cloud sync](../subsystems/workspaces.md)
- [Memory overview](../memory/README.md)
- [Services](../services/README.md)
- [Self-hosting](../operate/self-hosting.md)
- [Your installation](https://docs.1p.dev/parts/your-installation/)
