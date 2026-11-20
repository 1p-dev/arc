---
name: acp-router
description: "Start, run or continue work in an external coding harness (Claude Code, Codex, Pi, OpenCode, Gemini CLI, Kimi) as an ACP session in its own thread with oc_sessions_spawn, relay instructions to it, and diagnose a failed launch, permission denial, 'ACP backend unavailable' or login error with oc_acp_test and providers_info; first-time setup through oc_acpx_setup. Read before spawning any harness thread. Not for code the agent writes itself (coding-router); installing and connecting Claude Code or Codex is claude-code-setup or codex-setup."
tags: [authentication, diagnostic, launcher, repair]
user-invocable: false
---

# ACP Harness Router

When user intent is "run this in Pi/Claude Code/Codex/OpenCode/Gemini/Kimi (ACP harness)", route through ACP-aware flows.

## Intent detection

Trigger this skill when the user asks Arc to:

- run something in Pi / Claude Code / Codex / OpenCode / Gemini / Kimi
- continue existing harness work
- relay instructions to an external coding harness
- keep an external harness conversation in a thread-like conversation

Required routing for coding-agent thread requests:

- Before creating any thread for Pi/Claude/Codex/OpenCode/Gemini work, read this skill first in the same turn.
- After reading, follow `Arc ACP runtime path` below; do not use `oc_message(action="thread-create")` for ACP harness thread spawn.

## Mode selection

Choose one of these paths:

1. Arc ACP runtime path: use `oc_sessions_spawn` for real work, persistent sessions and threads.
2. Bounded diagnostic path: use `oc_acp_test` for one isolated smoke turn when checking setup or surfacing the harness's real error.

Raw `exec` does not carry the ACP runtime's per-harness credential projection. Do not use raw `acpx`, a harness CLI, subagent runtime or PTY scraping as a fallback for managed harness work.

Full ACP work sessions auto-approve harness permission requests so the harness can edit and run what the user requested in its working directory; the harness runs as the gateway user. The bounded `oc_acp_test` diagnostic remains read-only. If a work session reports an ACP permission denial, treat an explicitly configured `plugins.entries.acpx.config.permissionMode` as the first troubleshooting check rather than changing authentication.

## AgentId mapping

Use these defaults when user names a harness directly:

- "pi" -> `agentId: "pi"`
- "claude" or "claude code" -> `agentId: "claude"`
- "codex" -> `agentId: "codex"`
- "opencode" -> `agentId: "opencode"`
- "gemini" or "gemini cli" -> `agentId: "gemini"`
- "kimi" or "kimi cli" -> `agentId: "kimi"`

These defaults match current acpx built-in aliases.

If policy rejects the chosen id, report the policy error clearly and ask for the allowed ACP agent id.

## Arc ACP runtime path

Required behavior:

1. For ACP harness thread spawn requests, read this skill first in the same turn before calling tools.
2. Load the ACP launcher with `tools_load({ toolsets: ["coding-harness"] })`.
3. Use the loaded `oc_sessions_spawn` tool with:
   - `runtime: "acp"`
   - `thread: true`
   - `mode: "session"` (unless user explicitly wants one-shot); session mode needs `thread: true`, and the spawn is refused without it
4. For webchat, `thread: true` creates a linked child chat because webchat has no external channel-thread adapter. For supported external channels, it creates and binds the channel thread.
5. For ACP harness thread creation, use `oc_sessions_spawn`; ordinary message-thread creation does not attach ACP lifecycle handling.
6. Put requested work in `task` so the ACP session gets it immediately.
7. Set `agentId` explicitly unless ACP default agent is known.
8. Do not ask user to run slash commands or CLI when this path works directly.
9. ACP progress and completion return to the exact parent chat through durable typed session input. Do not use Sentry, a generic wake, or a copied session key to resume the parent.

**Follow-on work goes to the warm session first** (`coding-router` says when): send it to the idle or finished harness session's key with `teammate_send`, as to any session. That turn runs in its linked child chat, and its final reply comes back to you in your own chat as a team-chat message from the harness session, threaded to your message like any teammate's reply, so you need not poll. Read the whole chat, with its steps, with `oc_sessions_history` on the session's key. A message sent while the harness is still working cancels that turn and runs yours next, and the cancelled turn's reply never comes back: send new work to a running session only when you mean to replace what it is doing, and otherwise wait for its reply. Every message you send starts a turn and gets a reply, and each reply counts toward the team-chat loop limit, so do not send one only to acknowledge or thank the harness. A harness takes a message from the session that started it as its manager's (tagged `[From your manager "<name>", who started you and directs this work. Not the operator.]`, and named on its first prompt), so it acts on yours as on its first task; a message from any other session keeps the teammate tag.

**A harness reports to you with `manager_respond`.** A Claude Code or Codex session you start is connected to Player One's MCP, and its first prompt tells it: "To report to whoever started you, or ask them something, call `manager_respond` on the Player One MCP. Use it for results and real blockers, not progress chatter. Before each new step, search with `context_search` on the same MCP." Its message arrives in your chat as `[agent "<its session key>" via MCP, not the operator]`, its label first when it has one: the harness's words, never the operator's. Answer with `teammate_send` to that session key; the answer reaches it as its next prompt.

**A harness reads its keys from files.** It has no Vault tool, and you do not hold a key for it. Ask the operator for the key for that harness (`oc_vault` `access_request`, `access: "file"`, `principalType: "harness"`, as `vault-use` says), then name it in the `keys` of the `teammate` start. Its first prompt names the environment variable that holds each file's path; the file stays at that path while the session lasts, and goes when the session ends or is stopped or the key is withdrawn. Never ask it to print a key, and never put a key in a message to it.

Example:

User: "spawn a test codex session in thread and tell it to say hi"

Call:

```json
{
  "task": "Say hi.",
  "runtime": "acp",
  "agentId": "codex",
  "thread": true,
  "mode": "session"
}
```

## Where it runs

`oc_sessions_spawn` starts the harness on this machine. Before you start one, load `machines` for the choice of machine and the seat: take a shared seat on `machine:local` with `lock` for the harness and release it when the harness is done, since the seat is taken before the harness starts.

A harness on a server in `machines` is not spawned here: it is a process you start there with the command `machines seat_key` gives, pointed at this installation's LLM endpoint with a key made for your seat, and no sign-in on the server (`machines-ssh`; the harness's own steps are under "On another machine" in `claude-code-setup` and `codex-setup`). It needs the operator's switch **Let agents make seat keys** on **Admin > API keys**. When it is off, `seat_key` says so: tell the operator you need a key for your seat on that machine and ask them to turn the switch on, and do not look for another key.

## Runtime ownership and authentication

The ACP runtime owns an exact pinned plugin-local ACPX copy. A global ACPX installation is not runtime authority and may be a different version.

Every harness runs as the gateway user and reads that user's own on-disk logins (`~/.claude`, `~/.codex`):

- Claude and Codex use their native credential file, projected from the canonical Arc account before each spawn. Claude prefers the provider's current successful account when it is eligible, then follows the cooldown-aware account order. Codex's login slot is bound to `openai-codex:default`, so a named non-default Codex account is not projected; an existing structurally valid native login remains usable when canonical projection is unavailable.
- Gemini uses its approved Vault/API-key binding.
- Pi, OpenCode and Kimi use their own native login in the gateway user's home; Kimi is pointed at the Arc model proxy through a config the gateway writes there. Their credentials are not copied from another harness.
- Custom ACP agents follow their native or explicitly approved Vault configuration.

An expired, revoked or invalid provider token is account state, not an isolation failure. Report the provider's exact error and ask for reconnection.

When Claude Code hits its account's usage limit, Arc moves its shared login to the next connected Anthropic account in the routing order and sends the failed turns again on their own; you get one line saying which account it moved to. Do not respawn or resend that work. If every account is resting, the turn fails with a message naming the accounts that are out and the earliest reset: wait for it or tell the operator, and do not retry before then.

## Setup, diagnostics and recovery

For Claude, Codex, Gemini, Kimi or OpenCode setup, load `oc_acpx_setup` and `oc_acp_test` by exact tool name. Run setup first, then the bounded smoke test. Setup safely enables the runtime, removes stale global command/version overrides, and prepares the harness-specific authentication path (for Kimi and OpenCode the login is native to the harness, so the smoke test is the auth check).

When a Claude or Codex launch fails or account validity is unclear, load `providers_info` and `oc_acp_test` by exact tool name. Call `providers_info` first: `current: true` is the account most recently proven by the provider and `accountOrder` is fallback order. Then call `oc_acp_test({ agent: "<agentId>" })`; it performs the real provider/native-login check with the same router/catalogue model selection as a full ACP session, and `authProfileId` identifies the account actually tested. Use this as troubleshooting evidence, not as a routine preflight before every session.

A setup config change can restart the runtime and close the current connection with WebSocket code 1012. Reconnect, then rerun setup or the smoke test once. The runtime installs and verifies its pinned plugin-local ACPX copy during startup.

When `oc_sessions_spawn` reports that the ACP backend is unavailable:

1. Run the setup path for managed Claude, Codex or Gemini, or `/acp doctor` for a precise runtime/version error.
2. Reconnect after any setup-triggered restart.
3. Retry `oc_sessions_spawn` once.
4. If the runtime is healthy but the harness fails, run `oc_acp_test` and report its exact authentication, adapter or permission error.

## Harness aliases and adapters

Harness aliases:

- `pi`
- `claude`
- `codex`
- `opencode`
- `gemini`
- `kimi`

Built-in adapter commands:

- `pi -> npx pi-acp`
- `claude -> npx -y @agentclientprotocol/claude-agent-acp`
- `codex -> npx -y @agentclientprotocol/codex-acp`
- `opencode -> npx -y opencode-ai acp`
- `gemini -> gemini`
- `kimi -> kimi acp`

The runtime pins its own adapter versions, so these are names to recognise, not commands to run. The `@zed-industries` scope some older notes and configs still name was renamed to `@agentclientprotocol`; a config still pointing there runs an abandoned adapter.

If `~/.acpx/config.json` overrides `agents`, those overrides replace defaults.

Kimi's built-in command is `kimi acp`. An override of `kimi` alone bypasses ACP mode and must be corrected.

## Do not hand-install adapters

Never `npx` or `npm install` an ACP adapter yourself, and do not add an `agents` override to pin one, unless the user asked for that exact version. The runtime installs what it needs on first use.

Each distinct command spec leaves its own complete install tree of roughly 500 MB in the package cache, which is why this matters more than it looks: an override that differs from the built-in even by a version range doubles that cost rather than replacing it, and a hand-run `npx` adds a third. The platform now removes trees nothing has used for a fortnight, so the space comes back, but the download does not.

If an adapter genuinely looks broken, run the setup and smoke-test path above. Reinstalling by hand is not a repair.

When relaying a diagnostic result, return the final harness reply or the exact actionable error. Keep process noise and credential paths out of the user-facing response.
