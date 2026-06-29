---
name: claude-code-setup
description: "Install and set up Claude Code on this instance so it can be used as a coding harness (in chat via acpx, and as `claude --print`). Walks the on-demand flow: install the CLI, enable the ACP runtime, connect the user's Claude account (with their permission), and verify. Load when the user says: set up / install Claude Code, use Claude Code here, connect Claude Code, enable the Claude coding agent, Claude Code says not authenticated. Sibling of codex-setup / gemini-setup (same shape, different harness)."
metadata:
  openclaw:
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

Persistent, sudo-free — it lands in `/data/state/tools` and survives restarts:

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
sanctioned config writer — never hand-edit `openclaw.json`). **Read its `nextStep`**
— it tells you exactly what's left (install the CLI, connect the account, or ready).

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

- **PASS** (a normal model reply) → done. Tell the user Claude Code is ready.
- **"Authentication required"** → the login isn't valid. Most common cause: an older
  account connected before the Claude Code scope fix. Ask permission and have them
  **reconnect** their Claude account, then re-test.
- **acpx not found / CLI missing** → go back to step 1/2 (the `nextStep` from
  `oc_acpx_setup` says which).

## After setup

- The user can now use Claude Code in chat (route via `coding-router` → `acp-router`,
  `agentId: "claude"`) and as `claude --print`.
- It survives restarts — no need to redo this unless they disconnect their account.
- For the *working method* once it's running, see `claudeish`.

## Do not

- **Don't hand-edit `openclaw.json`** — use `oc_acpx_setup` (a bad write crash-loops
  the instance).
- **Don't connect their account without an explicit yes** this turn.
- **Don't install acpx** — it's baked. Only the `claude` CLI installs on demand.
- **Don't claim it works on faith** — `oc_acp_test` is the proof.

## Linked skills

| When you... | Read |
|---|---|
| Decide whether a coding job belongs here at all | `coding-router` |
| Launch Claude Code once it's set up | `acp-router` |
| Work *like* Claude Code (method/craft) | `claudeish` |
| Understand persistent installs | `toolbox` |
