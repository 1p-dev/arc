---
name: claude-code-setup
description: "What is particular to Claude Code as a coding harness: it runs on a Claude subscription (a Claude sign-in on Accounts; a Claude API key does not start it), installing the claude CLI without sudo for headless claude --print (permission mode, streaming through cli_mirror, model choice), and what it needs on one of the operator's own computers paired through Sidekick (Linux or macOS). Setting it up for someone until it answers is acp-router's journey with harness_setup; starting a harness agent on a working harness is acp-router. Sibling of codex-setup."
metadata:
  player-one:
    emoji: "🧰"
tier: deferred
tags: [coding, claude-code, setup, install, acp, onboarding, harness]
disable-model-invocation: true
---

# Claude Code setup

**To get Claude Code to do something, start the harness agent `claude` with `teammate` (`acp-router`)**, or one made on Claude Code that fits the work. It is on every installation and calls models through Arc's own account.

**To set it up for someone, follow "Getting a harness working" in `acp-router`:** `harness_setup({ agent: "claude" })` says the ways it runs, what stands and the one next step, and the operator's only part is signing in to Claude on Accounts when no Claude sign-in is connected. Claude Code runs on a Claude subscription: a Claude API key bills per use and does not start it (its `options` say so), so a person with only a key needs a Claude sign-in. Its sessions run the Claude Code their adapter fetches (`npx -y @agentclientprotocol/claude-agent-acp@0.109.0`, Claude Code 2.1.328), so nothing is installed for them.

This skill holds what is particular to Claude Code: running it headless, and running it on a paired computer.

## Installing the CLI, for headless use

The `claude` binary is for `claude --print` and the person's own use, never for a harness agent's sessions, which run in a config folder of Arc's (`CLAUDE_CONFIG_DIR`), never the gateway user's `~/.claude` where the person's own Claude sign-in sits. Persistent and sudo-free, in the configured tools directory (`toolbox`):

```bash
command -v claude || npm i -g @anthropic-ai/claude-code
claude --version
```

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
- **It runs in Arc's own folder for it there** (`~/.player-one/harnesses/claude/arc-endpoint`, as `CLAUDE_CONFIG_DIR`), never the person's own `~/.claude`, and reads only the project's settings, so neither their Claude sign-in nor an `env` block in their own settings can send its requests to their own endpoint and account.
- **Hooks, `apiKeyHelper` and scripts a hook runs see its model key,** so it works only in the operator's own repositories there.

## After setup

- For the *working method* once it is running, see `claudeish`.
- A Claude Code session Arc starts reports with `manager_respond`, searches with `context_search` and journals its work, through Player One's MCP; `acp-router` says how its starter answers.
- At an account's limit Arc moves a session on Arc's account to the next account in its list or waits, as Admin › Harnesses says (`ui-harnesses`).

## Do not

- **Don't hand-edit `1p.json`**: use `harness_setup` (a bad write crash-loops the instance).
- **Don't sign the harness in:** it runs only through Arc's endpoint, and a Claude sign-in is the operator's, on Accounts, which puts it in Claude Code's list.
- **Don't claim it works on faith:** a session that answers is the proof.

## Linked skills

| When you... | Read |
|---|---|
| Decide whether a coding job belongs here at all | `coding-router` |
| Start a harness agent on Claude Code once it's set up | `acp-router` |
| Run it on one of the operator's own computers paired through Sidekick, or on a server running Sidekick | `machines-sidekick` |
| Work *like* Claude Code (method/craft) | `claudeish` |
| Understand persistent installs | `toolbox` |
