---
name: opencode-setup
description: "Install and set up OpenCode as a coding harness on this instance: the opencode CLI, the ACP runtime with oc_acpx_setup, and either accounts and a model the operator picks for it on Admin, Harnesses, which run it through Arc's own endpoint, or a provider login of its own; verify. Also installs and starts it on another machine with no sign-in there, a server in machines or one of the operator's own computers paired through Sidekick (PC, Mac, Linux), through this installation's LLM endpoint with the seat's key. For install, set up, connect or headless opencode run requests; launching sessions on a working harness is acp-router. Sibling of pi-setup; the same setup for Claude Code is claude-code-setup, for Codex codex-setup."
metadata:
  player-one:
    emoji: "⌥"
tier: deferred
tags: [coding, opencode, setup, install, acp, acpx, onboarding, harness]
disable-model-invocation: true
---

# OpenCode setup

Get OpenCode working on this instance, on demand. It is **off until set up**: nothing is installed or enabled until the user asks. OpenCode is tied to no provider, so it runs on whichever accounts and model it is given; same shape as `pi-setup`.

## What "working" needs (three things)

1. **The CLI is present**: the `opencode` binary (`opencode-ai`).
2. **The ACP runtime is enabled**: the bundled `acpx` plugin and the `acp` config.
3. **Something to run on**, one of:
   - **Arc's own endpoint** (usual): an account in OpenCode's list on **Admin, Harnesses, OpenCode** and a model chosen there. OpenCode then signs in to nothing; Arc hands it its settings for each session.
   - **OpenCode's own login** (`opencode auth login`, kept in its own `auth.json`), used when Arc holds no account for it.

acpx is baked into the image, so you never install it.

## The flow

### 1. Install the `opencode` CLI (if missing)

Persistent and sudo-free, in the configured tools directory (`toolbox`):

```bash
command -v opencode || npm i -g opencode-ai
opencode --version
```

### 2. Enable the ACP runtime

```
oc_acpx_setup({ agent: "opencode" })
```

It turns on the acpx runtime and `acp` config through the sanctioned writer (never hand-edit `1p.json`). Read its `nextStep`. A first-time enable needs a runtime restart, which the runtime schedules itself and defers while runs are in flight (up to 5 minutes): `backendRegistered: false` means "written, waiting for that restart". Re-run until `backendRegistered: true` before telling the user it works.

### 3. Give it accounts and a model: ASK PERMISSION FIRST

Ask before wiring an account into a coding harness, even one already connected for chat:

> To let OpenCode run here, it needs a model and an account to run it on. I can let it use one of your connected accounts through Arc, for example your Claude or ChatGPT sign-in. Which one, and shall I set that up? (yes/no)

On **yes**, through Arc (the usual way), two things, both on **Admin, Harnesses, OpenCode** or with the tools:

- **The model**: the routing rule for scope `harness:opencode` (the `routing` tool's `set_rule`, or the tab's Model section). OpenCode has no model of Arc's choosing, so without one it does not run through Arc.
- **The account**: put it in OpenCode's list (`harness_pools` `add`, harness `opencode`, or the tab's Add account). OpenCode's list starts empty: no account joins it by itself, since no provider is OpenCode's own family. It must be an account of the provider the model comes from. A sign-in or a key on a plan goes in at once; a key that bills raises a card in the chat and goes in only on the operator's yes (`ui-harnesses` says how to ask).

Or with OpenCode's own login: `opencode auth login` for the provider they pick, kept in its own home. Never copy a key in from another harness or from the platform's provider slots.

### 4. Verify

- **Through Arc:** start a one-line session (`acp-router`, `agentId: "opencode"`) and check it answers. On **Admin, Harnesses, OpenCode** the session shows on its account. `oc_acp_test` checks only OpenCode's own login, so it fails for an OpenCode that has none even when sessions run through Arc.
- **On its own login:** `oc_acp_test({ agent: "opencode" })`. PASS is a normal model reply and `backendRegistered: true`; an auth error means no valid login, so redo step 3.

## After setup

- An OpenCode session Arc starts on this machine calls its models through Arc's own endpoint when, as it starts, Arc holds an account for it in OpenCode's list for the provider its model comes from, with a key of its own for that session, and keeps that for the session's life. Arc hands it an inline config (`OPENCODE_CONFIG_CONTENT`, which outranks a project's own `opencode.json` for what it sets) with one provider, the models the endpoint serves from that provider, the session's model as its model and its small model (the one it titles a session with), and every other provider off, so its `task` subagents run on those models too. At an account's limit Arc moves the session to the next or waits for the reset, as the rule's `onLimit` says. With no such account, OpenCode uses its own login, as before. The operator's own OpenCode settings and logins are left alone.
- A key that bills reaches OpenCode only from its list, with the operator's yes for it.
- Route OpenCode work through `coding-router` → `acp-router` (`agentId: "opencode"`). The acpx adapter command (`opencode acp`) is built in.

## On another machine

On a server in `machines` (`machines-ssh`), OpenCode signs in to nothing: it is pointed at this installation's LLM endpoint with the key made for your seat there.

- **The operator's switch must be on:** **Let agents make seat keys** on **Admin > API keys** (`gateway.apiKeys.seatKeys`). When it is off, `machines seat_key` answers `switch_off`: tell the operator you need a key for your seat on that machine and ask them to turn the switch on. Do not look for another key.
- **Install it there** sudo-free with `PATH` set in each command (Node 18 or later first, as `claude-code-setup` "On another machine" shows): `'export PATH="$HOME/.local/node/bin:$PATH"; npm i -g --no-fund --no-audit opencode-ai && opencode --version'`.
- **Choose the model** from the endpoint's own list (`GET /proxy/openai/v1/models`): a qualified `provider/model` id, the catalogue's coding pick for real work.
- **Give it the config Arc gives a local session,** in `OPENCODE_CONFIG_CONTENT`, with `P1_SEAT_KEY="$P1_SEAT_KEY"` beside it (the command `machines seat_key` gives). OpenCode substitutes `{env:...}` when it reads the config, so the key is in no file:

```json
{ "model": "arc/<provider/model>", "small_model": "arc/<provider/model>", "enabled_providers": ["arc"],
  "autoupdate": false, "share": "disabled",
  "provider": { "arc": { "npm": "@ai-sdk/openai-compatible", "name": "Arc",
    "options": { "baseURL": "<$P1_ENDPOINT>/proxy/openai/v1", "apiKey": "{env:P1_SEAT_KEY}" },
    "models": { "<provider/model>": { "limit": { "context": <its context>, "output": <its output limit> } } } } } }
```

  The endpoint's port is the seat's own on each run, so put the run's `$P1_ENDPOINT` in it as you start OpenCode. Then `opencode run "<the task>"` in a working folder for the task runs it once.
- **When it is done,** give the seat back (`lock` release): the key stops at once.

## On a paired computer

On one of the operator's own computers paired through Sidekick, OpenCode signs in to nothing either: it calls this installation's public endpoint with your seat's key, served from OpenCode's list on Admin > Harnesses. `machines-sidekick` has the flow (the computer, the seat, `machines seat_key` with `harness: "opencode"`, the run and its end); this is OpenCode's part of it.

- **The operator's switch:** seat keys need **Let agents make seat keys** on **Admin > API keys**; when it is off, ask the operator as `machines-sidekick` says.
- **Install it, with the person's ok:** on a Mac or Linux, OpenCode's installer, `curl -fsSL https://opencode.ai/install | bash`, which puts `opencode` in `~/.opencode/bin`; anywhere with Node, Windows included, `npm i -g opencode-ai`. `opencode --version` checks it.
- **Give it its config in `OPENCODE_CONFIG_CONTENT`** in the exec's `env`: the JSON "On another machine" shows, with `baseURL` set to the answer's `publicEndpoints.openai`. Nothing is written on the computer, and `enabled_providers` keeps it to Arc whatever the person's own `~/.config/opencode` holds. OpenCode reads the key from `P1_SEAT_KEY`, which the exec's `env` sets.
- **Run it** in a folder for the task, stdin closed (`machines-sidekick`): `opencode run "<the task>"`.

## Do not

- **Don't hand-edit `1p.json`**: use `oc_acpx_setup`.
- **Don't put an account in OpenCode's list or connect a provider without an explicit yes** this turn.
- **Don't install acpx**: it's baked. Only the `opencode` CLI installs on demand.
- **Don't copy credentials between harnesses.**

## Linked skills

| When you... | Read |
|---|---|
| Decide whether a coding job belongs here at all | `coding-router` |
| Launch OpenCode once it's set up | `acp-router` |
| Put accounts in its list, or choose its model and what it does at a limit | `ui-harnesses` |
| Run it on a server in `machines`, with the seat's key | `machines-ssh` |
| Run it on one of the operator's own computers paired through Sidekick | `machines-sidekick` |
| Connect the operator's own OpenCode Desktop app to Arc instead | `opencode-desktop-connect` |
| Understand persistent installs | `toolbox` |
