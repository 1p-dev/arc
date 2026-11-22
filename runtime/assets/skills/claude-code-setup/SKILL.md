---
name: claude-code-setup
description: "Install and set up Claude Code on this instance as a coding harness: install the claude CLI without sudo, turn on ACP with harness_setup, connect the operator's Claude account with their permission, verify with oc_acp_test; then run it headless with claude --print (permission mode, streaming through cli_mirror, model choice). Also what Claude Code needs on one of the operator's own computers paired through Sidekick (Linux or macOS), where a harness agent the operator set to that computer runs it with no sign-in there. For install, set up, connect, not-authenticated or headless claude --print requests; starting a harness agent on a working harness is acp-router. Sibling of codex-setup."
metadata:
  player-one:
    emoji: "🧰"
tier: deferred
tags: [coding, claude-code, setup, install, acp, onboarding, harness]
disable-model-invocation: true
---

# Claude Code setup

**To get Claude Code to do something, start the harness agent `claude` with `teammate` (`acp-router`)**, or one made on Claude Code that fits the work. It is on every installation and calls models through Arc's own account, so it needs no sign-in of its own. Come here when that start fails saying what is missing, for an agent set to its own login, or for headless `claude --print`.

Get Claude Code working on this instance, on demand. It is **off until set up** —
nothing is installed or enabled for a tenant until the user asks. Once done, the
login persists across restarts and image rolls (it's stored on the durable disk),
so this is a one-time setup per account.

This is the **Claude Code** flavour. `codex-setup` / `gemini-setup` are the same four steps with a different package and account — keep the shape identical when you add them. Arc's own ACP client and the tools below are shared by all harnesses.

## What "working" needs (three things)

1. **The CLI is present**: the `claude` binary, for `claude --print` and the setup checks. A session Arc starts runs the Claude Code its adapter bundles (`npx -y @agentclientprotocol/claude-agent-acp@0.109.0`, Claude Code 2.1.328), not the one on PATH.
2. **ACP is on**: the `acp` config, which `harness_setup` turns on.
3. **Claude Code is authenticated** — the user's Claude account, projected into the
   CLI's login file.

Arc's ACP client is part of the gateway and is ready when it starts, so there is nothing to install or restart for it. You install only the `claude` CLI, and you never need sudo.

## The flow

### 1. Install the `claude` CLI (if missing)

Persistent and sudo-free. It lands in the configured tools directory and survives restarts:

```bash
command -v claude || npm i -g @anthropic-ai/claude-code
claude --version
```

(See `toolbox` for how persistent installs work.) Skip if `claude --version` already
works.

### 2. Turn on ACP

```
harness_setup({ agent: "claude" })
```

This idempotently turns on `acp.enabled` and `acp.dispatch.enabled` through the sanctioned config writer (never hand-edit `1p.json`) and projects Arc's Claude sign-in into Claude Code's login file. It needs no restart. **Read its `nextStep`**: it says what's left (connect the account, or ready). `cliInstalled: false` means step 1 is still to do.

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

- **PASS** (`ok: true`: a normal model reply) → done. Tell the user Claude Code is ready.
- **"claude is not authenticated"** in `error` → the login isn't valid. Most common cause: an older account connected before the Claude Code scope fix. Ask permission and have them **reconnect** their Claude account, then re-test.
- **Any other `error`** → it names the real cause (for example an adapter npm could not fetch); fix that, then re-test.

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
- **A harness agent's session gets its model from the platform.** It takes the agent's own default model when its settings name one, else the recommended Anthropic coding model from the catalogue as Claude Code's tier (`opus`), at high reasoning, which a `scope=harness:claude` routing rule overrides (see `config-routing` → "Coding-harness model selection"). Don't set `--model` there.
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

The same task can also go to a harness agent on Claude Code (`acp-router`: `teammate` start with `agentId: "claude"`), which approves Claude Code's own permission prompts with "allow once" and takes no raw `--model`: change a session's model with the chat's model picker or `/acp model`.

## On a paired computer

Claude Code runs on one of the operator's own computers paired through Sidekick as a harness agent whose machine is that computer, which only the operator sets, on the agent's page (`ui-agents`). Arc starts Claude Code's adapter there over Sidekick and speaks to it as to one on this machine, so it signs in to nothing there: it calls this installation's public endpoint with a key Arc makes for its session, and its Player One tools travel inside the connection. `machines-sidekick` has the flow; this is Claude Code's part of it. A server reached over ssh runs it the same way once Sidekick runs there, paired as a computer.

- **The computer runs Linux or macOS,** its Sidekick connection is in Full access, and it has Node 18 or later with `npx` on its PATH: the adapter is fetched through `npx` and brings its own Claude Code, so nothing else needs installing. Windows is refused for now.
- **Its reach decides its sandbox.** With `folder` reach it runs in Claude Code's own sandbox, which on Linux needs bubblewrap (`command -v bwrap`); with `computer` reach, the operator's yes, it runs without one.
- **It reads only the project's settings there,** so an `env` block in the person's own `~/.claude/settings.json` cannot send its requests to their own endpoint and account.
- **Hooks, `apiKeyHelper` and scripts a hook runs see its model key,** so it works only in the operator's own repositories there.

## After setup

- Use Claude Code in chat via the streaming `claude --print` recipe above, or start the harness agent `claude`, or one made on Claude Code (`acp-router`).
- It survives restarts — no need to redo this unless they disconnect their account.
- For the *working method* once it's running, see `claudeish`.
- A Claude Code session Arc starts is connected to Player One's MCP and told on its first prompt: "To report to whoever started you, or ask them something, call `manager_respond` on the Player One MCP. Use it for results and real blockers, not progress chatter. Before each new step, search with `context_search` on the same MCP." Nothing to set up; `acp-router` says how its starter answers.
- A Claude Code session Arc starts on this machine calls its models through Arc's own endpoint when, as it starts, Arc holds a Claude sign-in (or another plan account) for it, with a key of its own for that session, and keeps that for the session's life: Arc keeps the session on one account, and at that account's limit moves it to the next or waits for the reset, as the routing rule for scope `harness:claude` says (`onLimit`, Admin, Harnesses). The accounts it may use are its own list (Admin, Harnesses, or the `harness_pools` tool): Claude sign-ins are in it by themselves, and a key that bills per token only when the operator puts it there; the list's order is the order they are tried in. With no plan account in Arc, Claude Code uses its own login, as before. Nothing to set up; `oc_acp_test` still checks its own login.
- A key it needs reaches it as a file, not as text: the operator grants the key to the harness agent (`vault-use`), the `teammate` start names it in `keys`, and the first prompt names the environment variable that holds the file's path. The file stays at that path while the session lasts. Nothing to set up here.

## Do not

- **Don't hand-edit `1p.json`** — use `harness_setup` (a bad write crash-loops the instance).
- **Don't connect their account without an explicit yes** this turn.
- **Don't claim it works on faith** — `oc_acp_test` with `ok: true` is the proof.

## Linked skills

| When you... | Read |
|---|---|
| Decide whether a coding job belongs here at all | `coding-router` |
| Start a harness agent on Claude Code once it's set up | `acp-router` |
| Run it on one of the operator's own computers paired through Sidekick, or on a server running Sidekick | `machines-sidekick` |
| Work *like* Claude Code (method/craft) | `claudeish` |
| Understand persistent installs | `toolbox` |
