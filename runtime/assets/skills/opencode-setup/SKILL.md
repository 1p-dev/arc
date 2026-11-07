---
name: opencode-setup
description: "Install and set up OpenCode on this instance as a coding harness, in chat through acpx and as the opencode CLI: install it, enable the ACP runtime, connect a provider with the user's permission, and verify. Triggers: set up or install OpenCode, use OpenCode here, enable the OpenCode coding agent."
metadata:
  player-one:
    summary: "Installing and setting up OpenCode as a coding harness on this instance: the opencode CLI, the ACP runtime and a provider login. Only when the user asks to install or enable it; the same setup for Claude Code is `claude-code-setup`, for Codex `codex-setup`."
    emoji: "⌥"
tier: deferred
tags: [coding, opencode, setup, install, acp, acpx, onboarding, harness]
disable-model-invocation: true
---

# OpenCode setup

Get OpenCode working on this instance, on demand. It is **off until set up** —
nothing is installed or enabled until the user asks.

Same shape as `claude-code-setup` / `codex-setup`, with one difference in how it
**authenticates**: OpenCode keeps its **own native provider logins** in its isolated
harness home (its `auth.json`). There is no OAuth projection from a platform account
and no key copying from another harness — `oc_acp_test` is the authoritative check.

OpenCode is multi-provider: unlike Claude Code / Codex / Gemini it isn't tied to one
vendor, so step 3 is about whichever provider the user wants it to run on.

## What "working" needs (three things)

1. **The CLI is present** — the `opencode` binary.
2. **The ACP runtime is enabled** — the bundled `acpx` plugin + `acp` config.
3. **A provider is connected** — via OpenCode's own `opencode auth login`, stored in
   its own auth file.

acpx (the shared ACP layer) is **baked into the image**, so you never install it.
You install only the `opencode` CLI, sudo-free.

## The flow

### 1. Install the `opencode` CLI (if missing)

Persistent and sudo-free. It lands in the configured tools directory and survives restarts:

```bash
command -v opencode || npm i -g opencode-ai
opencode --version
```

(See `toolbox`.) Skip if `opencode --version` already works.

### 2. Enable the ACP runtime

```
oc_acpx_setup({ agent: "opencode" })
```

Idempotently turns on the acpx runtime + `acp` config via the sanctioned writer (never
hand-edit `1p.json`). **Read its `nextStep`** — it says exactly what's left.
A first-time enable needs a runtime restart, which the runtime schedules itself and
defers while runs are in flight (up to 5 minutes): `backendRegistered: false` means
"written, waiting for that restart", and ACP spawns fail until it lands. Wait for it
(re-run setup until `backendRegistered: true`) before telling the user it works.

### 3. Connect a provider — ASK PERMISSION FIRST

OpenCode runs on whichever model provider the user gives it. **Always ask permission
before wiring an account or key into the coding harness.** Tell, don't quiz:

> To let OpenCode run here, it needs a model provider of your choice (for example an
> Anthropic or OpenAI API key) connected through its own login. Which provider should
> it use — and shall I set that up? (yes/no)

On **yes**: use OpenCode's own `opencode auth login` flow for that provider. The
credential lives in OpenCode's isolated harness home and persists on the durable disk.
Don't proceed without a yes, and never copy credentials in from another harness or
from the platform's provider slots — isolation is the contract.

### 4. Verify (the gate)

```
oc_acp_test({ agent: "opencode" })
```

- **PASS** (`ok: true`: a normal model reply AND `backendRegistered: true`) → done.
  Tell the user OpenCode is ready.
- **`backendRegistered: false`** → the login works but the runtime has not loaded the
  ACP runtime yet (the restart from step 2 has not landed). Wait, then re-test. Not a pass.
- **Auth error** → no valid provider login; redo step 3 and re-test.
- **acpx not found / CLI missing** → go back to step 1/2 (the `nextStep` from
  `oc_acpx_setup` says which).

## After setup

Route OpenCode work through the ACP runtime (`coding-router` → `acp-router`,
`agentId: "opencode"`) — it applies the runtime's isolation, streaming and permission
policy. The acpx adapter command (`opencode acp`) is built in.

## Do not

- **Don't hand-edit `1p.json`** — use `oc_acpx_setup`.
- **Don't connect a provider without an explicit yes** this turn.
- **Don't install acpx** — it's baked. Only the `opencode` CLI installs on demand.
- **Don't copy credentials between harnesses** — OpenCode's logins are its own.

## Linked skills

| When you... | Read |
|---|---|
| Decide whether a coding job belongs here at all | `coding-router` |
| Launch OpenCode once it's set up | `acp-router` |
| Understand persistent installs | `toolbox` |
