---
name: claude-code-setup
description: "Install and set up Claude Code on this instance as a coding harness: install the claude CLI without sudo, enable the ACP runtime with oc_acpx_setup, connect the operator's Claude account with their permission, verify with oc_acp_test; then run it headless with claude --print (permission mode, streaming through cli_mirror, model choice). Also installs and starts it on another machine with no sign-in there, a server in machines or one of the operator's own computers paired through Sidekick (PC, Mac, Linux), pointed at this installation's LLM endpoint with the seat's key, which needs the operator's switch Let agents make seat keys. For install, set up, connect, not-authenticated or headless claude --print requests; launching sessions on a working harness is acp-router. Sibling of codex-setup."
metadata:
  player-one:
    emoji: "🧰"
tier: deferred
tags: [coding, claude-code, setup, install, acp, acpx, onboarding, harness]
disable-model-invocation: true
---

# Claude Code setup

Get Claude Code working on this instance, on demand. It is **off until set up** —
nothing is installed or enabled for a tenant until the user asks. Once done, the
login persists across restarts and image rolls (it's stored on the durable disk),
so this is a one-time setup per account.

This is the **Claude Code** flavour. `codex-setup` / `gemini-setup` are the same
four steps with a different package and account — keep the shape identical when you
add them. The runtime layer (acpx) and the tools below are shared by all harnesses.

## What "working" needs (three things)

1. **The CLI is present** — the `claude` binary.
2. **The ACP runtime is enabled** — the bundled `acpx` plugin + `acp` config.
3. **Claude Code is authenticated** — the user's Claude account, projected into the
   CLI's login file.

acpx (the shared ACP layer) is **baked into the image**, so you never install it.
You install only the `claude` CLI, and you never need sudo.

## The flow

### 1. Install the `claude` CLI (if missing)

Persistent and sudo-free. It lands in the configured tools directory and survives restarts:

```bash
command -v claude || npm i -g @anthropic-ai/claude-code
claude --version
```

(See `toolbox` for how persistent installs work.) Skip if `claude --version` already
works.

### 2. Enable the ACP runtime

```
oc_acpx_setup({ agent: "claude" })
```

This safely + idempotently turns on the acpx runtime + `acp` config (via the
sanctioned config writer — never hand-edit `1p.json`). **Read its `nextStep`**
— it tells you exactly what's left (install the CLI, connect the account, or ready).

Enabling acpx for the first time is a **restart-required** config change. The runtime
schedules that restart itself and defers it while runs are in flight (up to 5 minutes).
The result says where that stands: `backendRegistered` is whether the running runtime
can serve `oc_sessions_spawn runtime:"acp"` *right now*; `backendRegistered: false` with
`restartRequired: true` means "written, waiting for the restart", and `restart` shows
whether it is deferred and on how many operations. Tell the user, wait for the runtime
log line `acpx runtime backend ready` (or re-run setup until `backendRegistered: true`),
and do not call it working before then. One `site_admin restart` is enough if none is
pending; a second request joins the first rather than hurrying it.

### 3. Connect the user's Claude account — ASK PERMISSION FIRST

Claude Code logs in with the user's own Claude account (same Anthropic OAuth used
for models). **Always ask permission before wiring an account into the coding
harness — even if Anthropic is already connected for models.** Tell, don't quiz:

> To let Claude Code run here, I'll connect it to your Claude account (the same one
> you use for models). It uses your Claude subscription. Shall I set that up? (yes/no)

On **yes**:
- If their Anthropic account isn't connected yet, walk them through connecting it
  (Settings → connect Claude / the OAuth flow). Connecting **auto-provisions** the
  Claude Code login.
- If it's already connected, confirm and provision the login.

Don't proceed without a yes.

### 4. Verify (the gate)

```
oc_acp_test({ agent: "claude" })
```

- **PASS** (`ok: true`: a normal model reply AND `backendRegistered: true`) → done.
  Tell the user Claude Code is ready.
- **`backendRegistered: false`** (`harnessOk` may still be true) → the binary and login
  work, but the running runtime has not loaded the ACP runtime yet: the restart from
  step 2 has not landed. Wait for it (`oc_acpx_setup` shows whether one is pending;
  `site_admin restart` if none is), then re-test. This is not a pass.
- **"Authentication required"** → the login isn't valid. Most common cause: an older
  account connected before the Claude Code scope fix. Ask permission and have them
  **reconnect** their Claude account, then re-test.
- **acpx not found / CLI missing** → go back to step 1/2 (the `nextStep` from
  `oc_acpx_setup` says which).

## Running Claude Code non-interactively (after setup)

Drive Claude Code with `claude --print` (no PTY). The flags below are **confirmed
(live-tested 2026-06-29)**; the first two are non-negotiable for headless use:

- **Headless runs need `--permission-mode acceptEdits`.** Since Claude Code 2.1.200
  (July 2026) the default permission mode is **manual** — EVERY tool call (not just
  file writes) stalls waiting for an interactive "Allow", so a plain `claude --print`
  hangs silently at the first tool call. `acceptEdits` auto-accepts file edits and,
  unlike `--permission-mode bypassPermissions` / the legacy
  `--dangerously-skip-permissions` (REFUSED under root), works regardless of user.
  Use `acceptEdits`.
- **`--output-format stream-json` requires `--verbose`** (else the CLI errors). Add
  **`--include-partial-messages`** for live token streaming.
- **In chat (ACP runtime), the platform picks the model for you.** On the
  `oc_sessions_spawn runtime:"acp"` path the runtime resolves the recommended Anthropic coding
  model from the catalogue and injects it as the acpx claude tier (`opus`), at high reasoning
  — operator-overridable via a `scope=harness:claude` routing rule (see `config-routing` →
  "Coding-harness model selection"). Don't set `--model` there.
- **Direct-CLI verify path only — pick the model from the catalogue, not from memory.**
  `claude --print` defaults to **Sonnet** (weaker for hard coding), and model ids go stale —
  so resolve the **recommended Anthropic coding model from the curated catalogue**
  (`coding-router` Step 4: `models.list`, the `recommended` + `coding` row for `anthropic`)
  and pass *that* id to `--model <id>`. Don't hardcode an id. Claude Code only uses
  **Anthropic** models.

**Default to LIVE STREAMING for anything beyond a one-liner** via **`cli_mirror`** (it streams the CLI live into the UI console). Recipe (the flags are live-confirmed; resolve `<id>` from the catalogue first — don't paste a literal):

```
cli_mirror({ command: "cd $HOME/.1p/workspaces/main/<app> && claude --print --model <recommended-anthropic-coding-model> --permission-mode acceptEdits --output-format stream-json --include-partial-messages --verbose 'Build a ... app'" })
```

- **Make this your default** for any build / multi-file / long task — a silent run reads
  as a crash. (Fallback: run it as a background `process` and poll.)
- **One-shot, no files** (a quick question): plain `claude --print` (text) is fine; no
  streaming needed.

The same task can also run through the ACP runtime (`coding-router` → `acp-router`,
`agentId: "claude"`), which applies its own permission policy (and can't take a raw
`--model` — pin via `acpx claude set model`).

## On another machine

Everything above is for this machine. On a server in `machines` (`machines-ssh`), Claude Code signs in to nothing: it is pointed at this installation's LLM endpoint with the key made for your seat there, so the operator's Claude account serves it without leaving this installation.

- **The operator's switch must be on:** **Let agents make seat keys** on **Admin > API keys** (`gateway.apiKeys.seatKeys`). When it is off, `machines seat_key` answers `switch_off`: tell the operator that to run Claude Code on that machine you need a key for your seat there, and ask them to turn the switch on, which lets agents make a key that works only while they hold a seat and for a day at most. Do not look for another key.
- **Install it there,** sudo-free, through `machines get`'s command. Commands over ssh do not read the account's profile, so set `PATH` in each one. Without Node 18 or later, put one in `~/.local` first:

```
'mkdir -p ~/.local && cd ~/.local && v=v22.19.0; a=$(uname -m | sed "s/x86_64/x64/; s/aarch64/arm64/"); f=node-$v-linux-$a.tar.xz; curl -fsSLO https://nodejs.org/dist/$v/$f && curl -fsSL https://nodejs.org/dist/$v/SHASUMS256.txt | grep " $f\$" | sha256sum -c - && tar -xJf $f && rm $f && ln -sfn node-$v-linux-$a node'
'export PATH="$HOME/.local/node/bin:$PATH"; npm i -g --no-fund --no-audit @anthropic-ai/claude-code && claude --version'
```

- **Start it** with the command `machines seat_key` gives, after taking the seat. Your command for the server makes a working folder for the task and runs `claude -p` there, with the endpoint's strict Anthropic surface and the seat key as its token. The prompt goes straight after `-p`, because `--allowedTools` takes every word after it:

```
'export PATH="$HOME/.local/node/bin:$PATH"; mkdir -p ~/work/<task> && cd ~/work/<task> && ANTHROPIC_BASE_URL="$P1_ENDPOINT/proxy/anthropic" ANTHROPIC_AUTH_TOKEN="$P1_SEAT_KEY" CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 claude -p "<the task>" --model <id> --permission-mode acceptEdits --allowedTools "Bash(npm test:*)"'
```

- **The model** is a plain Anthropic id from the endpoint's own list (the ids `GET /proxy/anthropic/v1/models` names): the catalogue's coding pick for real work, the smallest for a quick check.
- **Where the server has bubblewrap** (`command -v bwrap`), add `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` beside the token: Claude Code then keeps the token out of the commands its tools run. Without bubblewrap, or if Claude Code then refuses to start ("bubblewrap is required for subprocess env scrubbing"), leave it out.
- **When it is done,** give the seat back (`lock` release): the key stops at once. Ending the command ends Claude Code on the server, at once on a clean close and, after a network break, once the server notices (`machines-ssh`).

## On a paired computer

On one of the operator's own computers paired through Sidekick, Claude Code signs in to nothing either: it calls this installation's public endpoint with your seat's key, served from Claude Code's list on Admin > Harnesses. `machines-sidekick` has the flow (the computer, the seat, `machines seat_key` with `harness: "claude"`, the run and its end); this is Claude Code's part of it.

- **The operator's switch:** seat keys need **Let agents make seat keys** on **Admin > API keys**; when it is off, ask the operator as `machines-sidekick` says.
- **Install it, with the person's ok,** by Anthropic's installer for that system: on a Mac, Linux or WSL, `curl -fsSL https://claude.ai/install.sh | bash`, which puts `claude` in `~/.local/bin`; in PowerShell on Windows, `irm https://claude.ai/install.ps1 | iex`, which puts it in `%USERPROFILE%\.local\bin`. On Windows Claude Code needs Git for Windows for its shell tool. `claude --version` checks it.
- **It reads everything from its environment,** so it all goes in the exec's `env`, leaving the person's `~/.claude` as it is; the token outranks a saved sign-in. `connect.exec.env` already has `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`; add:
  - `ANTHROPIC_MODEL`: a plain Anthropic id the endpoint lists (`GET <publicEndpoints.anthropic>/v1/models` with the key as a bearer token).
  - `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL` and `ANTHROPIC_SMALL_FAST_MODEL`: the listed id of each family, or the main model for a family the list does not have. *Why: Claude Code picks these itself for subagents, and its defaults are ids the endpoint does not serve.*
- **Run it** in a folder for the task, stdin closed (`machines-sidekick`): `claude -p "<the task>" --setting-sources project --permission-mode acceptEdits`, the prompt straight after `-p` as above. *Why `--setting-sources project`: an `env` block in the person's own `~/.claude/settings.json` outranks the process environment and would send the run to their own endpoint and account.*
- **The scrub** keeps the token out of its tools' commands on Linux with bubblewrap (without `bwrap` Claude Code will not start: drop it there; on Windows it is unproven). It forces `acceptEdits` to default: name every tool needed on `--allowedTools`.
- **Its Player One MCP:** add the answer's `mcp.claudeCode` as it is: the key is read from `P1_SEAT_MCP` and hidden from the Bash tool. Hooks are not sandboxed and DO see it: only the operator's own repositories, whose hooks their team owns.

## After setup

- Use Claude Code in chat via the streaming `claude --print` recipe above, or route
  through `coding-router` → `acp-router` (`agentId: "claude"`).
- It survives restarts — no need to redo this unless they disconnect their account.
- For the *working method* once it's running, see `claudeish`.
- A Claude Code session Arc starts is connected to Player One's MCP and told on its first prompt: "To report to whoever started you, or ask them something, call `manager_respond` on the Player One MCP. Use it for results and real blockers, not progress chatter. Before each new step, search with `context_search` on the same MCP." Nothing to set up; `acp-router` says how its starter answers.
- A Claude Code session Arc starts on this machine calls its models through Arc's own endpoint when, as it starts, Arc holds a Claude sign-in (or another plan account) for it, with a key of its own for that session, and keeps that for the session's life: Arc keeps the session on one account, and at that account's limit moves it to the next or waits for the reset, as the routing rule for scope `harness:claude` says (`onLimit`, Admin, Harnesses). The accounts it may use are its own list (Admin, Harnesses, or the `harness_pools` tool): Claude sign-ins are in it by themselves, and a key that bills per token only when the operator puts it there; the list's order is the order they are tried in. With no plan account in Arc, Claude Code uses its own login, as before. Nothing to set up; `oc_acp_test` still checks its own login.
- A key it needs reaches it as a file, not as text: the operator grants the key to the harness (`vault-use`), the `teammate` start names it in `keys`, and the first prompt names the environment variable that holds the file's path. The file stays at that path while the session lasts. Nothing to set up here.

## Do not

- **Don't hand-edit `1p.json`** — use `oc_acpx_setup` (a bad write crash-loops
  the instance).
- **Don't connect their account without an explicit yes** this turn.
- **Don't install acpx** — it's baked. Only the `claude` CLI installs on demand.
- **Don't claim it works on faith** — `oc_acp_test` with `ok: true` (a harness reply
  *and* `backendRegistered: true`) is the proof; a reply with `backendRegistered: false`
  is not.

## Linked skills

| When you... | Read |
|---|---|
| Decide whether a coding job belongs here at all | `coding-router` |
| Launch Claude Code once it's set up | `acp-router` |
| Run it on a server in `machines`, with the seat's key | `machines-ssh` |
| Run it on one of the operator's own computers paired through Sidekick | `machines-sidekick` |
| Work *like* Claude Code (method/craft) | `claudeish` |
| Understand persistent installs | `toolbox` |
