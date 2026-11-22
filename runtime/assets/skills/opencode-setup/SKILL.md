---
name: opencode-setup
description: "Install and set up OpenCode as a coding harness on this instance: the opencode CLI, ACP turned on with harness_setup, and either accounts and a model the operator picks for it on Admin, Harnesses, which run it through Arc's own endpoint, or a provider login of its own; verify. Also what OpenCode needs on one of the operator's own computers paired through Sidekick (Linux or macOS), where a harness agent the operator set to that computer runs it. For install, set up, connect or headless opencode run requests; starting a harness agent on a working harness is acp-router. Sibling of pi-setup; the same setup for Claude Code is claude-code-setup, for Codex codex-setup."
metadata:
  player-one:
    emoji: "⌥"
tier: deferred
tags: [coding, opencode, setup, install, acp, onboarding, harness]
disable-model-invocation: true
---

# OpenCode setup

Get OpenCode working on this instance, on demand. It is **off until set up**: nothing is installed or enabled until the user asks. OpenCode is tied to no provider, so it runs on whichever accounts and model it is given; same shape as `pi-setup`.

## What "working" needs (three things)

1. **The CLI is present**: the `opencode` binary (`opencode-ai`).
2. **ACP is on**: the `acp` config, which `harness_setup` turns on.
3. **Something to run on**, one of:
   - **Arc's own endpoint** (usual): an account in OpenCode's list on **Admin, Harnesses, OpenCode** and a model chosen there. OpenCode then signs in to nothing; Arc hands it its settings for each session.
   - **OpenCode's own login** (`opencode auth login`, kept in its own `auth.json`), used when Arc holds no account for it.

Arc's ACP client is part of the gateway and is ready when it starts, so there is nothing to install or restart for it.

## The flow

### 1. Install the `opencode` CLI (if missing)

Persistent and sudo-free, in the configured tools directory (`toolbox`):

```bash
command -v opencode || npm i -g opencode-ai
opencode --version
```

### 2. Turn on ACP

```
harness_setup({ agent: "opencode" })
```

It turns on `acp.enabled` and `acp.dispatch.enabled` through the sanctioned writer (never hand-edit `1p.json`) and needs no restart. Read its `nextStep`. Its `authConnected` is null: OpenCode's own login is in its own home, which setup cannot see, so step 4 is the check.

### 3. Give it accounts and a model: ASK PERMISSION FIRST

Ask before wiring an account into a coding harness, even one already connected for chat:

> To let OpenCode run here, it needs a model and an account to run it on. I can let it use one of your connected accounts through Arc, for example your Claude or ChatGPT sign-in. Which one, and shall I set that up? (yes/no)

On **yes**, through Arc (the usual way), two things, both on **Admin, Harnesses, OpenCode** or with the tools:

- **The model**: the agent's own Model (`harness.model`, in its settings), or the routing rule for scope `harness:opencode` (the `routing` tool's `set_rule`, or the tab's Model section). A OpenCode agent made on Arc's account with no model is given the first model its list can serve; with no account in the list yet it is refused, so put the account in first. OpenCode has no model of Arc's choosing, so without one it does not run through Arc.
- **The account**: put it in OpenCode's list (`harness_pools` `add`, harness `opencode`, or the tab's Add account). OpenCode's list starts empty: no account joins it by itself, since no provider is OpenCode's own family. It must be an account of the provider the model comes from. A sign-in or a key on a plan goes in at once; a key that bills raises a card in the chat and goes in only on the operator's yes (`ui-harnesses` says how to ask).

Or with OpenCode's own login: `opencode auth login` for the provider they pick, kept in its own home. Never copy a key in from another harness or from the platform's provider slots.

### 4. Verify

- **Through Arc:** start a one-line session of a harness agent on OpenCode (`acp-router`; make one with `harness: { name: "opencode" }` when there is none) and check it answers. Its turns through Arc's endpoint fail at present ("Upstream inference failed"), while Pi and Kimi Code on the same route work; report that rather than changing accounts. On **Admin, Harnesses, OpenCode** the session shows on its account. `oc_acp_test` checks only OpenCode's own login, so it fails for an OpenCode that has none even when sessions run through Arc.
- **On its own login:** `oc_acp_test({ agent: "opencode" })`. PASS is `ok: true`, a normal model reply; an auth error means no valid login, so redo step 3.

## After setup

- An OpenCode session Arc starts on this machine calls its models through Arc's own endpoint when, as it starts, Arc holds an account for it in OpenCode's list for the provider its model comes from, with a key of its own for that session, and keeps that for the session's life. Arc hands it an inline config (`OPENCODE_CONFIG_CONTENT`, which outranks a project's own `opencode.json` for what it sets) with one provider, the models the endpoint serves from that provider, the session's model as its model and its small model (the one it titles a session with), and every other provider off, so its `task` subagents run on those models too. At an account's limit Arc moves the session to the next or waits for the reset, as the rule's `onLimit` says. With no such account, an OpenCode agent on Arc's account fails its start, saying why (no model, or no account for its model), rather than run on OpenCode's own login; an OpenCode agent set to its own login uses that, as before. The operator's own OpenCode settings and logins are left alone.
- A key that bills reaches OpenCode only from its list, with the operator's yes for it.
- OpenCode work goes to a harness agent on OpenCode, started with `teammate` (`coding-router`, `acp-router`). Its adapter command is `npx -y opencode-ai acp`, from OpenCode's definition in Arc.
- **It has the Player One MCP:** Arc gives each session a small bridge that hands that session's messages to Arc, which answers them as the session, so it reports with `manager_respond`, keeps its journal with `journal`, searches with `context_search` and messages other agents with `teammate`, as its agent's tool policy allows (`acp-router`).

## On a paired computer

OpenCode runs on one of the operator's own computers paired through Sidekick as a harness agent whose machine is that computer, which only the operator sets, on the agent's page (`ui-agents`). Arc starts its adapter there over Sidekick (`npx -y opencode-ai acp`, which fetches OpenCode itself, so the computer needs Node 18 or later with `npx` on its PATH) and speaks to it as to one on this machine. `machines-sidekick` has the flow; this is OpenCode's part of it. A server reached over ssh runs it the same way once Sidekick runs there, paired as a computer.

- **Through Arc's endpoint** it calls this installation's public address with a key Arc makes for its session, its config carried in its environment, so nothing is written on the computer and the person's own `~/.config/opencode` is left as it is. Its turns through Arc's endpoint fail at present ("Upstream inference failed"), here as on this installation; on its own login there (`opencode auth login`, by the person) it runs.
- **The computer runs Linux or macOS** and its Sidekick connection is in Full access; Windows is refused for now.
- **It runs there only with `computer` reach,** the operator's yes, since OpenCode has no sandbox Arc can hold to a folder on that computer: with `folder` reach it is refused there.
- **It has the Player One MCP there too,** through the same bridge: Sidekick carries the bridge's lines to Arc over its connection, and no key that opens Arc's tools goes to the computer. A Sidekick too old to carry them refuses the start with a sentence to update it.

## Do not

- **Don't hand-edit `1p.json`**: use `harness_setup`.
- **Don't put an account in OpenCode's list or connect a provider without an explicit yes** this turn.
- **Don't copy credentials between harnesses.**

## Linked skills

| When you... | Read |
|---|---|
| Decide whether a coding job belongs here at all | `coding-router` |
| Start or make a harness agent on OpenCode once it's set up | `acp-router` |
| Put accounts in its list, or choose its model and what it does at a limit | `ui-harnesses` |
| Run it on one of the operator's own computers paired through Sidekick, or on a server running Sidekick | `machines-sidekick` |
| Connect the operator's own OpenCode Desktop app to Arc instead | `opencode-desktop-connect` |
| Understand persistent installs | `toolbox` |
