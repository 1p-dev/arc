---
name: claude-code-setup
description: "Install and set up Claude Code on this instance as a coding harness, in chat through acpx and as claude --print: install the CLI, enable the ACP runtime, connect the user's Claude account with their permission, and verify. Triggers: set up or install Claude Code, use Claude Code here, connect Claude Code, enable the Claude coding agent, Claude Code says not authenticated. Sibling of the codex and gemini setup skills."
metadata:
  player-one:
    emoji: "🧰"
    summary: "Install and set up Claude Code on this instance as a coding harness: install the claude CLI without sudo, enable the ACP runtime with oc_acpx_setup, connect the operator's Claude account with their permission, verify with oc_acp_test; then run it headless with claude --print (permission mode, streaming through cli_mirror, model choice). For install, set up, connect, not-authenticated or headless claude --print requests; launching sessions on a working harness is acp-router. Sibling of codex-setup."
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

## After setup

- Use Claude Code in chat via the streaming `claude --print` recipe above, or route
  through `coding-router` → `acp-router` (`agentId: "claude"`).
- It survives restarts — no need to redo this unless they disconnect their account.
- For the *working method* once it's running, see `claudeish`.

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
| Work *like* Claude Code (method/craft) | `claudeish` |
| Understand persistent installs | `toolbox` |
