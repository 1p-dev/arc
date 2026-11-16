---
name: kimi-setup
description: "Install and set up the Kimi Code CLI (Moonshot AI) as a coding harness: the binary, the ACP runtime, and a Kimi or Moonshot sign-in. Applies only when the user asks to set up, install or enable Kimi here."
metadata:
  player-one:
    emoji: "🌙"
tier: deferred
tags: [coding, kimi, moonshot, setup, install, acp, acpx, onboarding, harness]
disable-model-invocation: true
---

# Kimi setup

Get the Kimi Code CLI (Moonshot AI) working on this instance, on demand. It is
**off until set up** — nothing is installed or enabled until the user asks.

Same shape as `claude-code-setup` / `codex-setup`, with one difference in how it
**authenticates**: Kimi keeps its **own native login** inside its isolated harness
home. There is no OAuth projection from a platform account and no key copying from
another harness — the login belongs to Kimi itself, and `oc_acp_test` is the
authoritative check of its state.

## What "working" needs (three things)

1. **The CLI is present** — the `kimi` binary.
2. **The ACP runtime is enabled** — the bundled `acpx` plugin + `acp` config.
3. **Kimi is signed in** — the user's Kimi account (Kimi Code OAuth) or a Moonshot
   Open Platform API key, held in Kimi's own login store.

acpx (the shared ACP layer) is **baked into the image**, so you never install it.
You install only the `kimi` CLI, sudo-free.

## The flow

### 1. Install the `kimi` CLI (if missing)

Persistent and sudo-free. It lands in the configured tools directory and survives restarts:

```bash
command -v kimi || npm i -g @moonshot-ai/kimi-code
kimi --version
```

(See `toolbox`.) Kimi Code CLI is the **Node** distribution (`@moonshot-ai/kimi-code`,
binary `kimi`); the legacy Python/uv `kimi-cli` is unmaintained — don't install that one.

### 2. Enable the ACP runtime

```
oc_acpx_setup({ agent: "kimi" })
```

Idempotently turns on the acpx runtime + `acp` config via the sanctioned writer (never
hand-edit `1p.json`). **Read its `nextStep`** — it says exactly what's left.
A first-time enable needs a runtime restart, which the runtime schedules itself and
defers while runs are in flight (up to 5 minutes): `backendRegistered: false` means
"written, waiting for that restart", and ACP spawns fail until it lands. Wait for it
(re-run setup until `backendRegistered: true`) before telling the user it works.

### 3. Sign in to Kimi — ASK PERMISSION FIRST

Kimi runs on the user's own Kimi/Moonshot account or API key. **Always ask permission
before wiring an account into the coding harness.** Tell, don't quiz:

> To let Kimi run here, it needs to sign in to your Kimi (Moonshot) account — either
> the Kimi Code login or a Moonshot API key. Shall I set that up? (yes/no)

On **yes**: run Kimi's own login (`/login` inside the CLI offers Kimi Code OAuth or an
API key). The login lives in Kimi's isolated harness home and persists on the durable
disk. Don't proceed without a yes, and never copy credentials in from another harness
or provider slot — isolation is the contract.

### 4. Verify (the gate)

```
oc_acp_test({ agent: "kimi" })
```

- **PASS** (`ok: true`: a normal model reply AND `backendRegistered: true`) → done.
  Tell the user Kimi is ready.
- **`backendRegistered: false`** → the login works but the runtime has not loaded the
  ACP runtime yet (the restart from step 2 has not landed). Wait, then re-test. Not a pass.
- **Auth error** → the Kimi login isn't valid; redo step 3 and re-test.
- **acpx not found / CLI missing** → go back to step 1/2 (the `nextStep` from
  `oc_acpx_setup` says which).

## After setup

Route Kimi work through the ACP runtime (`coding-router` → `acp-router`,
`agentId: "kimi"`) — it applies the runtime's isolation, streaming and permission
policy. The acpx adapter command is `kimi acp` (built in — never override it to bare
`kimi`, which bypasses ACP mode).

## On another machine

On a server in `machines`, Kimi CLI signs in to nothing: it is pointed at this installation's LLM endpoint with a key made for your seat there (`machines-ssh` has how to add the server, take the seat, have the key made and start a command there). That needs the operator's switch **Let agents make seat keys** on **Admin > API keys** (`gateway.apiKeys.seatKeys`). When it is off, `machines seat_key` answers `switch_off`: tell the operator that to run Kimi CLI on that machine you need a key for your seat there, and ask them to turn the switch on; it lets agents make a key that works only while they hold a seat, and for a day at most. Do not look for another key. Its setup there is not written yet: it would use the OpenAI-compatible surface, `$P1_ENDPOINT/proxy/openai/v1`, with `$P1_SEAT_KEY` as its key.

## Do not

- **Don't hand-edit `1p.json`** — use `oc_acpx_setup`.
- **Don't sign in without an explicit yes** this turn.
- **Don't install acpx** — it's baked. Only the `kimi` CLI installs on demand.
- **Don't copy credentials between harnesses** — Kimi's login is its own.

## Linked skills

| When you... | Read |
|---|---|
| Decide whether a coding job belongs here at all | `coding-router` |
| Launch Kimi once it's set up | `acp-router` |
| Understand persistent installs | `toolbox` |
