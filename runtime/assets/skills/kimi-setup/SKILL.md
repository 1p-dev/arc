---
name: kimi-setup
description: "Install and set up the Kimi Code CLI (Moonshot AI) as a coding harness: the kimi binary, the ACP runtime with oc_acpx_setup, and either the operator's Kimi Code membership key in Arc, which routes Kimi through Arc's own endpoint, or Kimi's own login; verify. Also installs and starts it on another machine with no sign-in there, a server in machines or one of the operator's own computers paired through Sidekick (PC, Mac, Linux), through this installation's LLM endpoint with the seat's key. For install, set up, connect or headless kimi -p requests; launching sessions on a working harness is acp-router. Sibling of claude-code-setup and codex-setup."
metadata:
  player-one:
    emoji: "🌙"
tier: deferred
tags: [coding, kimi, kimi-code, moonshot, setup, install, acp, acpx, onboarding, harness]
disable-model-invocation: true
---

# Kimi setup

Get the Kimi Code CLI working on this instance, on demand. It is **off until set up**: nothing is installed or enabled until the user asks. Same four steps as `claude-code-setup` and `codex-setup`: Kimi Code's own family is the Kimi Code membership, as Claude sign-ins are Claude Code's.

## What "working" needs (three things)

1. **The CLI is present**: the `kimi` binary (`@moonshot-ai/kimi-code`, the Node distribution; the legacy Python `kimi-cli` is unmaintained, so don't install that one).
2. **The ACP runtime is enabled**: the bundled `acpx` plugin and the `acp` config.
3. **An account to run on**, one of:
   - **A Kimi Code membership key connected in Arc** (Accounts, the Kimi Code provider). It is in Kimi Code's list by itself, and a Kimi session then runs through Arc's own endpoint with no login of its own.
   - **Kimi's own login** (`/login` inside the CLI), used when Arc holds no account for it.

acpx is baked into the image, so you never install it.

## The flow

### 1. Install the `kimi` CLI (if missing)

Persistent and sudo-free, in the configured tools directory (`toolbox`):

```bash
command -v kimi || npm i -g @moonshot-ai/kimi-code
kimi --version
```

### 2. Enable the ACP runtime

```
oc_acpx_setup({ agent: "kimi" })
```

It turns on the acpx runtime and `acp` config through the sanctioned writer (never hand-edit `1p.json`). Read its `nextStep`. A first-time enable needs a runtime restart, which the runtime schedules itself and defers while runs are in flight (up to 5 minutes): `backendRegistered: false` means "written, waiting for that restart". Re-run until `backendRegistered: true` before telling the user it works.

### 3. Connect the account: ASK PERMISSION FIRST

Kimi runs on the user's Kimi Code membership. Ask before wiring an account into a coding harness, even one already connected for chat:

> To let Kimi Code run here, I'll use your Kimi Code membership. It draws on your plan's quota. Shall I set that up? (yes/no)

On **yes**:
- If their Kimi Code key is not connected in Arc, have them connect it on Accounts (the key comes from the Kimi Code console). It joins Kimi Code's list by itself, and every Kimi session then goes through Arc.
- If it is already connected, confirm it shows in **Admin, Harnesses, Kimi Code**.
- A Moonshot Open Platform key bills per token: it serves Kimi only once the operator puts it in Kimi Code's list with their yes (the `harness_pools` card), and only for a Moonshot model chosen for Kimi. `ui-harnesses` says how to ask.
- Without an account in Arc, Kimi's own `/login` works as before. Never copy a key in from another harness or provider slot.

### 4. Verify

- **Through Arc:** start a one-line session (`acp-router`, `agentId: "kimi"`) and check it answers. On **Admin, Harnesses, Kimi Code** the session shows on its account. `oc_acp_test` checks only Kimi's own login, so it fails for a Kimi that has none even when sessions run through Arc.
- **On its own login:** `oc_acp_test({ agent: "kimi" })`. PASS is a normal model reply and `backendRegistered: true`; an auth error means the login is not valid, so redo step 3.

## After setup

- A Kimi session Arc starts on this machine calls its models through Arc's own endpoint when, as it starts, Arc holds an account for it in Kimi Code's list for the provider its model comes from, with a key of its own for that session, and keeps that for the session's life. Its model is the routing rule for scope `harness:kimi`, else the catalogue's Kimi Code coding model. Arc gives it a Kimi home of its own for the provider its model comes from (`KIMI_CODE_HOME`, inside the state folder, so its sessions persist) whose config lists only the models the endpoint serves from that provider, the session's model as the default, so its subagents run on it too. At an account's limit Arc moves the session to the next or waits for the reset, as the rule's `onLimit` says (Admin, Harnesses). With no such account, Kimi uses its own login in `~/.kimi-code`, as before; a config an older build of Arc wrote there, naming only Arc's old proxy, is removed first.
- Route Kimi work through `coding-router` → `acp-router` (`agentId: "kimi"`). The acpx adapter command is `kimi acp`, built in: never override it to bare `kimi`, which bypasses ACP mode.

## On another machine

On a server in `machines` (`machines-ssh`), Kimi signs in to nothing: it is pointed at this installation's LLM endpoint with the key made for your seat there.

- **The operator's switch must be on:** **Let agents make seat keys** on **Admin > API keys** (`gateway.apiKeys.seatKeys`). When it is off, `machines seat_key` answers `switch_off`: tell the operator you need a key for your seat on that machine and ask them to turn the switch on. Do not look for another key.
- **Install it there** sudo-free with `PATH` set in each command (Node 18 or later first, as `claude-code-setup` "On another machine" shows): `'export PATH="$HOME/.local/node/bin:$PATH"; npm i -g --no-fund --no-audit @moonshot-ai/kimi-code && kimi --version'`.
- **Choose the model** from the endpoint's own list (`GET /proxy/openai/v1/models`): a qualified id such as `kimi/<model>`.
- **Give it a home of its own** with the config Arc writes for a local session, and start it with `KIMI_CODE_HOME` naming that folder and `P1_SEAT_KEY="$P1_SEAT_KEY"` (the command `machines seat_key` gives). `api_key_env` names the variable Kimi reads the key from on each request, so the key is in no file. Kimi refuses a model with no `max_context_size`. The endpoint's port is the seat's own on each run, so write `config.toml` with the run's `$P1_ENDPOINT` in the same command that starts Kimi:

```toml
default_model = "<provider/model>"

[providers.arc]
type = "openai"
base_url = "<$P1_ENDPOINT>/proxy/openai/v1"
api_key_env = "P1_SEAT_KEY"

[models."<provider/model>"]
provider = "arc"
model = "<provider/model>"
max_context_size = <its context>
```

  Then `kimi -p "<the task>"` in a working folder for the task runs it once and prints the answer (it takes no `--auto` beside `-p`).
- **When it is done,** give the seat back (`lock` release): the key stops at once.

## On a paired computer

On one of the operator's own computers paired through Sidekick, Kimi signs in to nothing either: it calls this installation's public endpoint with your seat's key, served from Kimi Code's list on Admin > Harnesses. `machines-sidekick` has the flow (the computer, the seat, `machines seat_key` with `harness: "kimi"`, the run and its end); this is Kimi's part of it.

- **The operator's switch:** seat keys need **Let agents make seat keys** on **Admin > API keys**; when it is off, ask the operator as `machines-sidekick` says.
- **Install it, with the person's ok,** by Moonshot's installer for that system: in PowerShell on Windows, `irm https://code.kimi.com/kimi-code/install.ps1 | iex`, which puts `kimi` in `%USERPROFILE%\.kimi-code\bin`; on a Mac or Linux, `curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash`, which puts it in `~/.kimi-code/bin`. Anywhere with Node, `npm i -g @moonshot-ai/kimi-code` does too. `kimi --version` checks it.
- **Give it a home of its own,** a folder such as `.kimi-code-arc` in the person's home, named by `KIMI_CODE_HOME` in the exec's `env` as an absolute path (`C:\Users\<them>\.kimi-code-arc`, `/home/<them>/.kimi-code-arc`: an `env` value is not expanded, so `~` and `%USERPROFILE%` do not work there), so the person's own `~/.kimi-code` is left as it is. Its `config.toml` is the one "On another machine" shows, with `base_url` set to the answer's `publicEndpoints.openai`, which stays the same, so write it once; give it a `[models."<id>"]` table, with its `max_context_size`, for each listed model it may use. Kimi reads the key from `P1_SEAT_KEY`, which the exec's `env` sets, so it is in no file.
- **Run it** in a folder for the task, stdin closed (`machines-sidekick`): `kimi -p "<the task>"`.

## Do not

- **Don't hand-edit `1p.json`**: use `oc_acpx_setup`.
- **Don't connect an account or sign in without an explicit yes** this turn.
- **Don't install acpx**: it's baked. Only the `kimi` CLI installs on demand.
- **Don't copy credentials between harnesses.**

## Linked skills

| When you... | Read |
|---|---|
| Decide whether a coding job belongs here at all | `coding-router` |
| Launch Kimi once it's set up | `acp-router` |
| Put accounts in its list, or choose its model and what it does at a limit | `ui-harnesses` |
| Run it on a server in `machines`, with the seat's key | `machines-ssh` |
| Run it on one of the operator's own computers paired through Sidekick | `machines-sidekick` |
| Understand persistent installs | `toolbox` |
