---
name: kimi-setup
description: "What is particular to the Kimi Code CLI (Moonshot AI) as a coding harness: its plan is a Kimi Code membership key on Accounts, a Moonshot Open Platform key bills and needs the operator's approval, its own login is /login in a terminal, harness_setup installs its CLI, and what it needs on one of the operator's own computers paired through Sidekick (Linux or macOS). Setting it up for someone until it answers is acp-router's journey with harness_setup; starting a harness agent on a working harness is acp-router. Sibling of claude-code-setup and codex-setup."
metadata:
  player-one:
    emoji: "🌙"
tier: deferred
tags: [coding, kimi, kimi-code, moonshot, setup, install, acp, onboarding, harness]
disable-model-invocation: true
---

# Kimi setup

**To set Kimi Code up for someone, follow "Getting a harness working" in `acp-router`:** `harness_setup({ agent: "kimi" })` installs the `kimi` CLI its sessions run (`@moonshot-ai/kimi-code`, the Node distribution), says the ways it runs, what stands and the one next step. No harness agent runs Kimi Code until one is made (`agent_create` with `harness: { name: "kimi" }`, with an id such as `kimi-code`, since `kimi` is reserved).

What is particular to Kimi Code:

- **Its plan is a Kimi Code membership key**, which the person makes in the Kimi Code console and connects on Accounts (the Kimi Code provider), or gives you through a secret field for `providers` to connect (`provider-setup`). It joins Kimi Code's list by itself, and every session then runs through Arc. A Moonshot Open Platform key bills per use: it serves Kimi Code once the operator approves it for Kimi Code on a card, and only for a Moonshot model chosen for it.
- **Its own login** is `/login` inside `kimi`, in a terminal, kept in `~/.kimi-code`. Arc cannot see it or complete it, so recommend Arc's account; `oc_acp_test({ agent: "kimi" })` checks that login and fails for a Kimi Code with none, even while its sessions through Arc work.
- Through Arc, Arc gives it a home of its own per provider (`KIMI_CODE_HOME`, inside the state folder, so its sessions persist) listing only the models the endpoint serves from that provider, the session's model as the default, so its subagents run on it too.
- **It has the Player One MCP** through Arc's bridge, which gives Kimi its tools as the session opens (Kimi takes no tools that arrive later, so a tool it loads it calls with `tools_call`), so it reports with `manager_respond`, journals, searches with `context_search` and messages other agents with `teammate`, as its agent's tool policy allows (`acp-router`).
- Headless, outside a harness agent: `kimi -p`. A shell install, where the CLI is wanted without setup (`toolbox`):

```bash
command -v kimi || npm i -g @moonshot-ai/kimi-code
kimi --version
```

## On a paired computer

Kimi Code runs on one of the operator's own computers paired through Sidekick as a harness agent whose machine is that computer, which only the operator sets, on the agent's page (`ui-agents`). Arc starts `kimi acp` there over Sidekick and speaks to it as to one on this machine. `machines-sidekick` has the flow; this is Kimi's part of it. A server reached over ssh runs it the same way once Sidekick runs there, paired as a computer.

- **Its account works there as here.** On Arc's own provider Arc writes Kimi's home for it (`KIMI_CODE_HOME`) in Arc's own folder on that computer, `~/.player-one/harnesses/kimi`, before each start, and Kimi calls its models at this installation's public address with the session's own key. On **Its own login** the person signs Kimi in on that computer (`/login` inside `kimi`).
- **Install it there, with the person's ok,** by Moonshot's installer, `curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash`, which puts `kimi` in `~/.kimi-code/bin`, or `npm i -g @moonshot-ai/kimi-code` where Node is. It must be on the PATH of the account Sidekick runs as (`machines-sidekick`). `kimi --version` checks it.
- **The computer runs Linux or macOS** and its Sidekick connection is in Full access; Windows is refused for now.
- **It runs there only with `computer` reach,** the operator's yes, since Kimi Code has no sandbox Arc can hold to a folder on that computer: with `folder` reach it is refused there.
- **It has the Player One MCP there too,** through the same bridge: Sidekick carries the bridge's lines to Arc over its connection, and no key that opens Arc's tools goes to the computer. A Sidekick too old to carry them refuses the start with a sentence to update it.

## Do not

- **Don't hand-edit `1p.json`**: use `harness_setup`.
- **Don't install the legacy Python `kimi-cli`**: it is unmaintained, and the definition names the Node one.
- **Don't copy credentials between harnesses.**

## Linked skills

| When you... | Read |
|---|---|
| Decide whether a coding job belongs here at all | `coding-router` |
| Start or make a harness agent on Kimi Code once it's set up | `acp-router` |
| Put accounts in its list, or choose its model and what it does at a limit | `ui-harnesses` |
| Run it on one of the operator's own computers paired through Sidekick, or on a server running Sidekick | `machines-sidekick` |
| Understand persistent installs | `toolbox` |
