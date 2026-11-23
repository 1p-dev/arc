---
name: copilot-setup
description: "Set up GitHub Copilot CLI as a coding harness: it runs only through Arc's endpoint, on a GitHub Copilot account the operator adds on Accounts (Sign in with GitHub, or a fine-grained token with Copilot Requests) or any other account in its list; harness_setup installs the copilot binary, turns ACP on and says what is missing; verify. For install, set up or 'add Copilot' requests; starting a harness agent on a working harness is acp-router. Sibling of claude-code-setup, codex-setup and kimi-setup."
metadata:
  player-one:
    emoji: "🐙"
tier: deferred
tags: [coding, copilot, github, github-copilot, setup, install, acp, onboarding, harness, accounts]
disable-model-invocation: true
---

# GitHub Copilot CLI setup

**To set it up, follow "Getting a harness working" in `acp-router`:** `harness_setup({ agent: "copilot" })` installs the CLI, turns ACP on and answers what is still missing and who sets it; run it again after each fix until it says `ready`. This skill holds only what is particular to Copilot.

## How it runs

GitHub Copilot CLI has no sign-in of its own in Arc: every session goes through Arc's endpoint in Copilot's bring-your-own-key mode, on an account of **its list** (Admin, Harnesses, GitHub Copilot CLI), so no token ever enters its process. The ways, which `harness_setup`'s `options` also gives:

- **The person's GitHub Copilot plan** (recommend this). The operator adds **GitHub Copilot** on [Accounts](/admin/accounts): **Sign in with GitHub** on its card (a code they enter on GitHub, then approve Arc), or a fine-grained GitHub token from their personal account that has the **Copilot Requests** permission (the card links GitHub's page for it; a classic `ghp_` token is refused). The account joins Copilot CLI's list by itself and runs on the plan's allowance. If GitHub says the account may bill past its allowance (a budget, or extra usage an organisation allows), it shows **Plan, can cost extra**, and it serves Copilot CLI only after the operator's Approve on the card `harness_pools` raises.
- **Any other account in its list**, for that provider's models: a Kimi Code key, a Claude sign-in, an OpenAI key (a key that bills goes in on the operator's card, as above).

The account is the operator's to add. From the operator's own chat you can start the sign-in for them: `providers` action=sign_in with provider `github-copilot` puts a card in this chat with GitHub's code and an Open GitHub button; they enter the code on GitHub and approve Arc only if GitHub's page names Arc. Never write the code or a link yourself. action=sign_in_status says when it is done, and as which GitHub account. Or, if they would rather give a token, collect it in a secret field and connect it with the `providers` tool, as for any key. Never ask for a token or their GitHub password in plain chat.

## What is particular

- **One model per session**: the agent's model, as `provider/model`. A different model applies from its next session.
- **Copilot Free serves only GPT-4.1 to Arc** (`github-copilot/gpt-4.1`, no credits): GitHub reaches Free's other models only through auto selection in its own apps. Arc offers an account only the models its plan serves, from GitHub's own list, so on Free the pickers and the harness's model list show GPT-4.1 alone, and an agent with no model of its own runs on it, since its harness's built-in profile falls to the first of Copilot's catalogue models the account is served; a paid plan serves the GitHub Copilot models its plan and its Copilot settings enable. A model refused as not served is the account's plan, not a fault: say which models it serves (the refusal names them) and pick one.
- Manual install, if `harness_setup` reports npm failing: `command -v copilot || npm i -g @github/copilot`, then `copilot --version` (Node 22 or later).

## Verify

Start a one-line session of a harness agent on GitHub Copilot CLI (`acp-router`; `harness_setup` names the agent, or make one with `harness: { name: "copilot" }`) and check it answers. On **Admin, Harnesses, GitHub Copilot CLI** the session shows on its account.

## After setup

- Copilot work goes to a harness agent on GitHub Copilot CLI, started with `teammate` (`coding-router`, `acp-router`). Its adapter command is `copilot --acp`, from its definition in Arc.
- It reads `AGENTS.md`, `CLAUDE.md` and `.github/copilot-instructions.md` from its folder, and runs subagents of its own.
- **Read-only** is its plan mode, which blocks file edits; GitHub calls it a safety net rather than a guarantee, since a shell command or an MCP tool can still change things.
- **It has the Player One MCP on this machine**, through Arc's bridge, which Copilot takes when it starts, so it reports with `manager_respond`, searches with `context_search` and messages other agents with `teammate`, as its agent's tool policy allows (`acp-router`). Of the agent's own MCP servers, remote ones reach it; a local one is left out with a notice, since Copilot takes local servers only on its command line.

## On a paired computer

GitHub Copilot CLI runs on one of the operator's own computers paired through Sidekick as a harness agent whose machine is that computer, which only the operator sets (`machines-sidekick` has the flow). It must be installed there (`npm i -g @github/copilot`, Node 22 or later, on the PATH of the account Sidekick runs as). It calls this installation's public address, on the same list, as on this machine; Arc's MCP reaches it through the same bridge.

## Do not

- **Don't run `copilot login`** or give Copilot a GitHub token in its environment: it runs on its list, through Arc.
- **Don't hand-edit `1p.json`**: use `harness_setup`.

## Linked skills

| When you... | Read |
|---|---|
| Set up any harness, step by step | `acp-router` ("Getting a harness working") |
| Decide whether a coding job belongs here at all | `coding-router` |
| Put accounts in its list, or choose its model and what it does at a limit | `ui-harnesses` |
| Connect GitHub Copilot or another account | `ui-providers` |
| Understand persistent installs | `toolbox` |
