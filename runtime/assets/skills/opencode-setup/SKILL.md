---
name: opencode-setup
description: "What is particular to OpenCode as a coding harness: it has no provider of its own, so its list on Admin, Harnesses starts empty and it runs on any account put there with a model of that account's provider; its turns through Arc's endpoint fail at present (#155); its own login is opencode auth login; and what it needs on one of the operator's own computers paired through Sidekick (Linux or macOS). Setting it up for someone until it answers is acp-router's journey with harness_setup; starting a harness agent on a working harness is acp-router. The same for Claude Code is claude-code-setup, for Codex codex-setup, for Kimi Code kimi-setup."
metadata:
  player-one:
    emoji: "⌥"
tier: deferred
tags: [coding, opencode, setup, install, acp, onboarding, harness]
disable-model-invocation: true
---

# OpenCode setup

**To set OpenCode up for someone, follow "Getting a harness working" in `acp-router`:** `harness_setup({ agent: "opencode" })` says the ways it runs, what stands and the one next step. Its sessions run the OpenCode their adapter fetches (`npx -y opencode-ai acp`), so nothing is installed for them. No harness agent runs OpenCode until one is made (`agent_create` with `harness: { name: "opencode" }`, named `opencode`); made once its list holds an account, it is given the first model that list serves.

What is particular to OpenCode:

- **It has no provider of its own.** Its list on Admin › Harnesses starts empty, and nothing joins by itself: put in an account the person already has (`harness_pools` `add`; a sign-in or a key on a plan goes in at once, a key that bills goes in once the operator approves it on a card), then make the agent. Ask which account only when they hold more than one that fits.
- **Its turns through Arc's endpoint fail at present** ("Upstream inference failed", [#155](https://github.com/1p-dev/arc/issues/155)), while Kimi Code on the same route works. Say so when recommending it; for a coding agent on a plan they hold now, Kimi Code, Claude Code or Codex works today.
- **Its own login** is `opencode auth login` in a terminal, for the provider the person picks, kept in its own `auth.json`. Arc cannot see it or complete it; `oc_acp_test({ agent: "opencode" })` checks it.
- Through Arc, Arc hands it an inline config (`OPENCODE_CONFIG_CONTENT`, which outranks a project's own `opencode.json` for what it sets) with one provider and the models the endpoint serves from it, the session's model as its model and its small model, every other provider off, so its `task` subagents run on those models too. The person's own OpenCode settings and logins are left alone.
- **It has the Player One MCP** through Arc's bridge, so it reports with `manager_respond`, journals, searches with `context_search` and messages other agents with `teammate`, as its agent's tool policy allows (`acp-router`).
- Headless, outside a harness agent: `opencode run`. A shell install, where the CLI is wanted (`toolbox`):

```bash
command -v opencode || npm i -g opencode-ai
opencode --version
```

## On a paired computer

OpenCode runs on one of the operator's own computers paired through Sidekick as a harness agent whose machine is that computer, which only the operator sets, on the agent's page (`ui-agents`). Arc starts its adapter there over Sidekick (`npx -y opencode-ai acp`, which fetches OpenCode itself, so the computer needs Node 18 or later with `npx` on its PATH) and speaks to it as to one on this machine. `machines-sidekick` has the flow; this is OpenCode's part of it. A server reached over ssh runs it the same way once Sidekick runs there, paired as a computer.

- **Through Arc's endpoint** it calls this installation's public address with a key Arc makes for its session, its config carried in its environment, so nothing is written on the computer and the person's own `~/.config/opencode` is left as it is. Its turns through Arc's endpoint fail at present ("Upstream inference failed"), here as on this installation; on its own login there (`opencode auth login`, by the person) it runs.
- **The computer runs Linux or macOS** and its Sidekick connection is in Full access; Windows is refused for now.
- **It runs there only with `computer` reach,** the operator's yes, since OpenCode has no sandbox Arc can hold to a folder on that computer: with `folder` reach it is refused there.
- **It has the Player One MCP there too,** through the same bridge: Sidekick carries the bridge's lines to Arc over its connection, and no key that opens Arc's tools goes to the computer. A Sidekick too old to carry them refuses the start with a sentence to update it.

## Do not

- **Don't hand-edit `1p.json`**: use `harness_setup`.
- **Don't copy credentials between harnesses** or from the platform's provider slots into OpenCode's own login.

## Linked skills

| When you... | Read |
|---|---|
| Decide whether a coding job belongs here at all | `coding-router` |
| Start or make a harness agent on OpenCode once it's set up | `acp-router` |
| Put accounts in its list, or choose its model and what it does at a limit | `ui-harnesses` |
| Run it on one of the operator's own computers paired through Sidekick, or on a server running Sidekick | `machines-sidekick` |
| Connect the operator's own OpenCode Desktop app to Arc instead | `opencode-desktop-connect` |
| Understand persistent installs | `toolbox` |
