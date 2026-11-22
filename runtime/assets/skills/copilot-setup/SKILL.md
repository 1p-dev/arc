---
name: copilot-setup
description: "Install and set up GitHub Copilot CLI as a coding harness: the copilot binary, ACP turned on with harness_setup, and either Arc's own accounts (its bring-your-own-key mode through Arc's endpoint, no GitHub sign-in) or its own GitHub sign-in, a fine-grained token kept in the Vault that the operator approves on the card harness_setup's loginToken raises; verify. For install, set up or sign-in requests; starting a harness agent on a working harness is acp-router. Sibling of claude-code-setup, codex-setup and kimi-setup."
metadata:
  player-one:
    emoji: "🐙"
tier: deferred
tags: [coding, copilot, github, setup, install, acp, onboarding, harness]
disable-model-invocation: true
---

# GitHub Copilot CLI setup

Get GitHub Copilot CLI working on this instance, on demand. It is **off until set up**: nothing is installed or enabled until the user asks. Same steps as `kimi-setup`.

## What "working" needs (three things)

1. **The CLI is present**: the `copilot` binary (`@github/copilot`, which needs Node 22 or later).
2. **ACP is on**: the `acp` config, which `harness_setup` turns on.
3. **An account to run on**, one of:
   - **Arc's own accounts** (the default for a new agent). Copilot runs in its bring-your-own-key mode through Arc's endpoint, on an account in GitHub Copilot CLI's list (Admin, Harnesses), with no GitHub sign-in at all. A session runs on one model, the agent's; a different model applies from its next session.
   - **Its own GitHub sign-in.** A GitHub token kept in Arc's Vault, which every session on its own sign-in is given. The operator approves the Vault item once, on a card, and that is their yes for Copilot's sessions to use it.

## The flow

### 1. Install the `copilot` CLI (if missing)

Persistent and sudo-free, in the configured tools directory (`toolbox`):

```bash
command -v copilot || npm i -g @github/copilot
copilot --version
```

### 2. Turn on ACP

```
harness_setup({ agent: "copilot" })
```

It turns on `acp.enabled` and `acp.dispatch.enabled` through the sanctioned writer and needs no restart. Its `loginToken` says whether a Vault item is named for Copilot's own sign-in (`named`, `missing`, or `asked` while a card waits); a named item works only once the operator has approved it on its card, and a session on an unapproved one is refused saying so. Read its `nextStep`.

### 3. Its own sign-in, if wanted: ASK FIRST, and only the operator approves it

Copilot's own sign-in draws on the person's GitHub Copilot plan. Copilot Free has a monthly allowance of requests, and each reply spends some of it.

1. Ask before wiring their plan into a harness:
   > To let GitHub Copilot CLI run on your own Copilot plan, I'll need a GitHub token for it in the Vault. It spends your plan's requests (Copilot Free has a monthly allowance). Shall I set that up? (yes/no)
2. On **yes**, the person makes the token on GitHub themselves: a **fine-grained personal access token**, owned by their personal account, with the account permission **Copilot Requests**. A classic token (`ghp_...`) does not work. They store it in the Vault with a secret field in a form card, never in the chat.
3. Ask for it with `harness_setup({ agent: "copilot", loginToken: "vault:{id}" })`. That writes nothing: it raises a card in this chat naming GitHub Copilot CLI and the item's title and kind, and only the operator's Allow writes it and gives the item its purpose grant. Only a plain API key or secret qualifies, never a password, private key or a key the Vault holds to one host (`login_item_refused`). An empty `loginToken` removes it, in a turn the operator drives.

On Copilot Free there is no model to choose: GitHub picks it, and Arc sends none. Arc gives the token to each Copilot session on its own sign-in in `COPILOT_GITHUB_TOKEN`, in that session's own process only, never on a command line, in a log or in Copilot's own config, and keeps it out of Copilot's shell. Copilot's own `copilot login` is not used.

### 4. Verify

- **Through Arc:** start a one-line session of a harness agent on GitHub Copilot CLI (`acp-router`; make one with `harness: { name: "copilot" }` when there is none) and check it answers. On **Admin, Harnesses, GitHub Copilot CLI** the session shows on its account.
- **On its own sign-in:** the same, with an agent whose account is **Its own sign-in**. A session refused with "the operator has named none" needs step 3.

## After setup

- Copilot work goes to a harness agent on GitHub Copilot CLI, started with `teammate` (`coding-router`, `acp-router`). Its adapter command is `copilot --acp`, from its definition in Arc.
- It reads `AGENTS.md`, `CLAUDE.md` and `.github/copilot-instructions.md` from its folder, and runs subagents of its own.
- **Read-only** is its plan mode, which blocks file edits; GitHub calls it a safety net rather than a guarantee, since a shell command or an MCP tool can still change things.
- **It has the Player One MCP on this machine**, through Arc's bridge, which Copilot takes when it starts, so it reports with `manager_respond`, searches with `context_search` and messages other agents with `teammate`, as its agent's tool policy allows (`acp-router`). Of the agent's own MCP servers, remote ones reach it; a local one is left out with a notice, since Copilot takes local servers only on its command line.

## On a paired computer

GitHub Copilot CLI runs on one of the operator's own computers paired through Sidekick as a harness agent whose machine is that computer, which only the operator sets (`machines-sidekick` has the flow). It must be installed there (`npm i -g @github/copilot`, Node 22 or later, on the PATH of the account Sidekick runs as). On **Arc's accounts** it calls this installation's public address, as on this machine. On **Its own sign-in** it uses that computer's own Copilot login (`copilot login` there, by the person): the Vault token named here never goes to a computer. Arc's MCP reaches it there through the same bridge.

## Do not

- **Don't hand-edit `1p.json`**: use `harness_setup`.
- **Don't ask for, read or paste the token in chat**, and don't run `copilot login`: the token lives in the Vault and the operator approves it on the card.
- **Don't name the Vault item yourself** from a turn the operator is not driving: it is refused, and it is their yes to give.

## Linked skills

| When you... | Read |
|---|---|
| Decide whether a coding job belongs here at all | `coding-router` |
| Start or make a harness agent on GitHub Copilot CLI once it's set up | `acp-router` |
| Put accounts in its list, or choose its model and what it does at a limit | `ui-harnesses` |
| Understand persistent installs | `toolbox` |
