---
name: kimi-setup
description: "Install and set up the Kimi Code CLI (Moonshot AI) as a coding harness: the kimi binary, ACP turned on with harness_setup, and either the operator's Kimi Code membership key in Arc, which routes Kimi through Arc's own endpoint, or Kimi's own login; verify. Also what Kimi needs on one of the operator's own computers paired through Sidekick (Linux or macOS), where a harness agent the operator set to that computer runs it on its own login there. For install, set up, connect or headless kimi -p requests; starting a harness agent on a working harness is acp-router. Sibling of claude-code-setup and codex-setup."
metadata:
  player-one:
    emoji: "🌙"
tier: deferred
tags: [coding, kimi, kimi-code, moonshot, setup, install, acp, onboarding, harness]
disable-model-invocation: true
---

# Kimi setup

Get the Kimi Code CLI working on this instance, on demand. It is **off until set up**: nothing is installed or enabled until the user asks. Same four steps as `claude-code-setup` and `codex-setup`: Kimi Code's own family is the Kimi Code membership, as Claude sign-ins are Claude Code's.

## What "working" needs (three things)

1. **The CLI is present**: the `kimi` binary (`@moonshot-ai/kimi-code`, the Node distribution; the legacy Python `kimi-cli` is unmaintained, so don't install that one).
2. **ACP is on**: the `acp` config, which `harness_setup` turns on.
3. **An account to run on**, one of:
   - **A Kimi Code membership key connected in Arc** (Accounts, the Kimi Code provider). It is in Kimi Code's list by itself, and a Kimi session then runs through Arc's own endpoint with no login of its own.
   - **Kimi's own login** (`/login` inside the CLI), used when Arc holds no account for it.

Arc's ACP client is part of the gateway and is ready when it starts, so there is nothing to install or restart for it.

## The flow

### 1. Install the `kimi` CLI (if missing)

Persistent and sudo-free, in the configured tools directory (`toolbox`):

```bash
command -v kimi || npm i -g @moonshot-ai/kimi-code
kimi --version
```

### 2. Turn on ACP

```
harness_setup({ agent: "kimi" })
```

It turns on `acp.enabled` and `acp.dispatch.enabled` through the sanctioned writer (never hand-edit `1p.json`) and needs no restart. Read its `nextStep`. Its `authConnected` is null: Kimi's own login is in its own home, which setup cannot see, so step 4 is the check.

### 3. Connect the account: ASK PERMISSION FIRST

Kimi runs on the user's Kimi Code membership. Ask before wiring an account into a coding harness, even one already connected for chat:

> To let Kimi Code run here, I'll use your Kimi Code membership. It draws on your plan's quota. Shall I set that up? (yes/no)

On **yes**:
- If their Kimi Code key is not connected in Arc, have them connect it on Accounts (the key comes from the Kimi Code console). It joins Kimi Code's list by itself, and every Kimi session then goes through Arc.
- If it is already connected, confirm it shows in **Admin, Harnesses, Kimi Code**.
- A Moonshot Open Platform key bills per token: it serves Kimi only once the operator puts it in Kimi Code's list with their yes (the `harness_pools` card), and only for a Moonshot model chosen for Kimi. `ui-harnesses` says how to ask.
- Without an account in Arc, Kimi's own `/login` works as before. Never copy a key in from another harness or provider slot.

### 4. Verify

- **Through Arc:** start a one-line session of a harness agent on Kimi Code (`acp-router`; make one with `harness: { name: "kimi" }` when there is none) and check it answers. On **Admin, Harnesses, Kimi Code** the session shows on its account. `oc_acp_test` checks only Kimi's own login, so it fails for a Kimi that has none even when sessions run through Arc.
- **On its own login:** `oc_acp_test({ agent: "kimi" })`. PASS is `ok: true`, a normal model reply; an auth error means the login is not valid, so redo step 3.

## After setup

- A Kimi session Arc starts on this machine calls its models through Arc's own endpoint when, as it starts, Arc holds an account for it in Kimi Code's list for the provider its model comes from, with a key of its own for that session, and keeps that for the session's life. Its model is the routing rule for scope `harness:kimi`, else the catalogue's Kimi Code coding model. Arc gives it a Kimi home of its own for the provider its model comes from (`KIMI_CODE_HOME`, inside the state folder, so its sessions persist) whose config lists only the models the endpoint serves from that provider, the session's model as the default, so its subagents run on it too. At an account's limit Arc moves the session to the next or waits for the reset, as the rule's `onLimit` says (Admin, Harnesses). With no such account, Kimi uses its own login in `~/.kimi-code`, as before; a config an older build of Arc wrote there, naming only Arc's old proxy, is removed first.
- Kimi work goes to a harness agent on Kimi Code, started with `teammate` (`coding-router`, `acp-router`). Its adapter command is `kimi acp`, from Kimi Code's definition in Arc.
- **It has the Player One MCP:** Arc starts a small bridge for each session that hands that session's messages to Arc, which answers them as the session, and gives Kimi its tools as the session opens (Kimi takes no tools that arrive later), so it reports with `manager_respond`, keeps its journal with `journal`, searches with `context_search` and messages other agents with `teammate`, as its agent's tool policy allows (`acp-router`).

## On a paired computer

Kimi Code runs on one of the operator's own computers paired through Sidekick as a harness agent whose machine is that computer, which only the operator sets, on the agent's page (`ui-agents`). Arc starts `kimi acp` there over Sidekick and speaks to it as to one on this machine. `machines-sidekick` has the flow; this is Kimi's part of it. A server reached over ssh runs it the same way once Sidekick runs there, paired as a computer.

- **Its account works there as here.** On Arc's own provider Arc writes Kimi's home for it (`KIMI_CODE_HOME`) in Arc's own folder on that computer, `~/.player-one/harnesses/kimi`, before each start, and Kimi calls its models at this installation's public address with the session's own key. On **Its own login** the person signs Kimi in on that computer (`/login` inside `kimi`).
- **Install it there, with the person's ok,** by Moonshot's installer, `curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash`, which puts `kimi` in `~/.kimi-code/bin`, or `npm i -g @moonshot-ai/kimi-code` where Node is. It must be on the PATH of the account Sidekick runs as (`machines-sidekick`). `kimi --version` checks it.
- **The computer runs Linux or macOS** and its Sidekick connection is in Full access; Windows is refused for now.
- **It runs there only with `computer` reach,** the operator's yes, since Kimi Code has no sandbox Arc can hold to a folder on that computer: with `folder` reach it is refused there.
- **It has the Player One MCP there too,** through the same bridge: Sidekick carries the bridge's lines to Arc over its connection, and no key that opens Arc's tools goes to the computer. A Sidekick too old to carry them refuses the start with a sentence to update it.

## Do not

- **Don't hand-edit `1p.json`**: use `harness_setup`.
- **Don't connect an account or sign in without an explicit yes** this turn.
- **Don't copy credentials between harnesses.**

## Linked skills

| When you... | Read |
|---|---|
| Decide whether a coding job belongs here at all | `coding-router` |
| Start or make a harness agent on Kimi Code once it's set up | `acp-router` |
| Put accounts in its list, or choose its model and what it does at a limit | `ui-harnesses` |
| Run it on one of the operator's own computers paired through Sidekick, or on a server running Sidekick | `machines-sidekick` |
| Understand persistent installs | `toolbox` |
