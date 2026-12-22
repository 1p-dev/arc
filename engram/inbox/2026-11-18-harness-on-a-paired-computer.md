---
date: 2026-11-18
topic: A coding harness on the operator's own computer paired through Sidekick, as a machine in the machines list (phase 3, Layer 1): the sidekick kind, seat_key with no listener, the harness a key serves, the skills, and what the real binaries showed
---

# A harness on a paired computer (2026-11-18, Layer 1)

Arc build lane after the operator's direction of 18 Nov: "for coding harnesses recommend that heavy work be done on remote machines with memory - and help them set that up if needed", and, after the main agent on dev-host fumbled installing Kimi Code and Pi on a Sidekick-connected Windows PC: "it was asked to install on my pc - that's the point ... users need remote machines they install harnesses on and run". Standing ruling: every harness calls its models through Arc's endpoints, not its own login or a raw provider key. Design: `.local/arc-build/harness-on-sidekick-pass.md` (sections 3 and 6). Plan: an internal plan, phase 3.

## The failure that started it

The agent installed both harnesses over `exec host node`, loaded only `machines` (which knew servers only), searched the Vault for a raw OpenAI key and tried `pi --provider openai --model gpt-4o-mini` wrapped in `player-one-vault env ...`. The refusal opened with "Connected tool use is local-only; remote node and SSH commands need a separately trusted runtime", which named nothing it had written. Three gaps: no machine record for a paired computer, no seat key without ssh, and no skill that says how.

## Decisions (settled by the operator's direction, carried by the coordinator)

- **Route:** the Sidekick on the person's own machine, natively (PowerShell on Windows, macOS, Linux). On WSL the route is Sidekick's Linux service inside WSL, a computer of its own; not the Windows Sidekick running `wsl.exe`.
- **Accounts:** the seat key, served by the harness's own list on Admin > Harnesses with its failover. Not the person's own login, not a raw provider key, unless the operator asks in so many words.
- **Teardown by recipe:** exec `timeout` equal to the seat's time left; the starter kills the run and releases the seat on every exit path. No new Sidekick code.
- **Linux service account:** sidekickd runs as `sidekick`; the skill says so and uses the person's own account where the desktop app runs as them. "Run as a person's account" is not built.

## What was built

- **`sidekick` machine kind** (`runtime/src/machines/`): the record holds the node id only (`node_id`, unique, letters, digits and `._:-`). Schema version 69 (`MACHINES_PAIRED_COMPUTERS_SCHEMA_VERSION`) rebuilds the `machines` table once, since SQLite cannot change a CHECK in place: new table beside the old, every row copied with its rowid (damaged handles are rowids), old dropped, in one transaction, after the boot's pre-migration copy. `INSERT OR IGNORE` skips only a row the old CHECKs should have refused. A rollback to an older image reads a `sidekick` row as damaged and still writes ssh rows (node_id defaults to NULL).
- **The list** reads `node.list` each time (`machines/paired.ts`, pure): each paired computer's `computer` (shown name, connected, platform, the hardware phrase, `memoryGb` and `cpu` parsed from `<model>, <cpu>, <N> GB`, access, `runsCommands`), and `pairedComputersNotListed`. Add takes `kind: "sidekick"` and `node` (the name on the Sidekick line or the id), resolved with `resolveNodeMatches`.
- **`seat_key` on a paired computer** (`agents/tools/machines-seat-key-paired.ts`): checks the node is paired here, connected and runs a shell, and that the installation knows its public URL, before any key is made; answers `seatKey` (vault ref), `publicEndpoints` and `connect.exec` (`host: "node"`, node, `background: true`, `timeout` = seconds left on the seat, `env: { P1_SEAT_KEY: "vault:{id}" }`). Refusals: `harness_required`, `computer_not_paired` (a record restored from another installation, or a forgotten computer), `not_a_computer`, `computer_offline`, `no_public_address`, and the seat keys' own (`switch_off`, `no_seat`) word for word.
- **The harness a key serves:** `seat_key` on either kind requires `harness` (`harness_required`), stored on `seat_keys.harness` (nullable, schema 69). `resolveHarnessCaller` reads it ahead of the session's `acp.agent`, so a machine seat key is served from that harness's own list (order, onLimit, billing consent), and stays held to it when the starter's session row cannot be read. Before this, a machine seat key was an ordinary completions key to the endpoint: the plain walk, which offers billing keys placed for chat. A seat's live key is given again only for the harness it was made for; another harness is refused (`other_harness`, `nextAction: lock.release`) rather than ending a key a harness may still be running on, and a key from before the column is refused the same way, so it is never served as a chat is.
- **The operator-device rule** (review must-fix): `machines` now asks the decider exec on a node asks (`resolveOperatorDeviceRefusal`) before it shows what a paired computer is, adds one or has a key made for one (`operator_devices_only`), failing closed. Before, a channel stranger's or a phone caller's turn could have listed the operator's computers with their hardware and had a key made for one.
- **Exec refusal** (`nodeVaultWrapperRefusal` in `bash-tools.exec-node-shell-vault.ts`): "Not run: a paired computer has no player-one-vault launcher ... write the reference straight into the command, or into an env value such as env: { OPENAI_API_KEY: "vault:{id}" } ...".
- **Skills:** `machines-sidekick` (new child of `machines`), "On a paired computer" in each of claude-code-setup, codex-setup, kimi-setup, opencode-setup and pi-setup, heavy work in `machines` (linked from `coding-router` and `arc-harness`), routing from `sidekick-router`, and `machines-ssh` now names the harness on `seat_key`.

## What the real binaries showed (runner, stand-in serving only Arc's ids)

Two runs on a light runner (runner-3), uncommitted scripts in `.local/arc-build/harness-sidekick-probe/` (`standin.mjs` serves the OpenAI surface's chat completions and Responses API and the strict Anthropic surface's Messages, only the ids given, 401 without the key, 404 for any other id; `run.sh` installs each harness into a fresh home as its setup skill says and runs one turn on exactly the skill's settings, with `P1_SEAT_KEY` holding the key as the computer holds it once Sidekick has substituted `vault:{id}`; `check.mjs` judges the stand-in's log per turn; `run-claude-settings.sh` the settings-precedence follow-up). Sent as a base64 tarball in the `run-on.sh` command, as the earlier probe was.

- Installs: `curl -fsSL https://claude.ai/install.sh | bash` (Claude Code 2.1.327, `~/.local/bin`), `curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash` (Kimi Code 2.6.3, `~/.kimi-code/bin`), `curl -fsSL https://opencode.ai/install | bash` (OpenCode 1.19.6, `~/.opencode/bin`), `npm i -g @openai/codex @earendil-works/pi-coding-agent` (Pi 1.5.2). All rc 0. The Windows installers (`install.ps1` for Claude Code and Kimi) answer 200 but were not run.
- Every turn PASS: rc 0, "pong", every request a served id, the key, 200. Claude Code: one `POST /proxy/anthropic/v1/messages`, `claude-opus-5-5`. Codex with the provider given only by `-c` flags (no config file): one `POST /proxy/openai/v1/responses`, `openai-codex/gpt-6-luna`. Kimi with its own `KIMI_CODE_HOME`: one chat completion, `kimi/kimi-for-coding`. OpenCode with `OPENCODE_CONFIG_CONTENT`: two chat completions (the turn and its title), `anthropic/claude-opus-5-5`. Pi with its own `PI_CODING_AGENT_DIR`: one chat completion.
- **A person's own `~/.claude/settings.json` `env` block outranks the process environment.** With `{"env":{"ANTHROPIC_BASE_URL":"<elsewhere>","ANTHROPIC_AUTH_TOKEN":"<theirs>"}}` there, Claude Code sent nothing to the stand-in and timed out. With `--setting-sources project` (or `local`) every request reached it with the seat key. An `apiKeyHelper` there did not outrank `ANTHROPIC_AUTH_TOKEN`. So `claude-code-setup` runs it with `--setting-sources project` on a paired computer.
- What a harness left in the fresh home: `~/.codex` (Codex's session logs, though its settings came from flags), `~/.config/opencode` (OpenCode's own state), `~/.kimi-code` (the install). None of the person's own settings files was written.

## The review (independent, Opus)

Two must-fixes, both taken: the operator-device gate above, and the harness required on both kinds with `other_harness` (an ssh key with no harness took the plain walk; a reused key ignored the harness asked for, so a key made with none while a machine was ssh came back after it was re-added as a paired computer). Should-fixes taken: a seat with no time left refuses instead of a run with exec's 1800 s default; the resolved node id goes through `readNodeId`; the platform is read as one line; the rebuild logs `evt=machines-table-rebuilt`; the skills' contradictions (local "is the answer" against heavy work, Claude's key as `ANTHROPIC_AUTH_TOKEN` in place of `P1_SEAT_KEY`, env paths must be absolute since an `env` value is not expanded, an empty harness list as a failure case).

## Gotchas

- Windows PowerShell 5.1 `Set-Content -Encoding utf8` writes a BOM; a JSON settings file then fails to parse in Node-based harnesses. The skill says `[System.IO.File]::WriteAllText`.
- An installer that edits PATH does so for new shells: the persistent Sidekick shell does not see it until the harness is called by full path or the folder is put on PATH for that command.
- `-c` values for Codex need no quotes (a value that is not valid TOML is read as a string), so one command works in PowerShell and bash.

## Left for Layer 2

A watcher or lease so a harness stops when the starter or the Sidekick connection is gone; a harness session in the tree on a node (needs a stdio transport in Sidekick); running as the person's account on a Linux server; WSL idle shutdown taking sidekickd with it; the PowerShell variants of the settings run live on a Windows computer (the probe ran the Linux ones); a machine seat key's harness sessions are not listed on Admin > Harnesses' sessions section (only harness sessions are).
