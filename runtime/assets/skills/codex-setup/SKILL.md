---
name: codex-setup
description: "What is particular to OpenAI Codex as a coding harness: it runs on a ChatGPT plan (a ChatGPT sign-in on Accounts) or an OpenAI API key the operator approves for it, installing the codex CLI for headless codex exec (write sandbox, streaming through cli_mirror, model choice, analytics opt-out), and what it needs on one of the operator's own computers paired through Sidekick (Linux or macOS). Setting it up for someone until it answers is acp-router's journey with harness_setup; starting a harness agent on a working harness is acp-router. Sibling of claude-code-setup."
metadata:
  player-one:
    emoji: "⌁"
tier: deferred
tags: [coding, codex, openai, setup, install, acp, onboarding, harness]
disable-model-invocation: true
---

# Codex setup

**To get Codex to do something, start the harness agent `codex` with `teammate` (`acp-router`)**, or one made on Codex that fits the work. It is on every installation and calls models through Arc's own account.

**To set it up for someone, follow "Getting a harness working" in `acp-router`:** `harness_setup({ agent: "codex" })` says the ways it runs, what stands and the one next step, and the operator's only part is signing in to ChatGPT on Accounts when no ChatGPT sign-in is connected. An OpenAI API key can run it too, on an OpenAI model, once the operator approves the key for Codex on a card; the setup's checks name the steps. Its sessions run the Codex their adapter fetches (`npx -y @agentclientprotocol/codex-acp@1.13.1`, Codex 0.156.1), so nothing is installed for them.

This skill holds what is particular to Codex: running it headless, and running it on a paired computer.

## Installing the CLI, for headless use

The `codex` binary is for `codex exec` and the person's own use, never for a harness agent's sessions. Persistent and sudo-free, in the configured tools directory (`toolbox`). Codex sends anonymous usage analytics to OpenAI by default and has no environment opt-out, so seed the config file's (kept as it is when the section already exists):

```bash
command -v codex || npm i -g @openai/codex
codex --version
mkdir -p ~/.codex
grep -qs '^\[analytics\]' ~/.codex/config.toml || printf '\n[analytics]\nenabled = false\n' >> ~/.codex/config.toml
```

## Running Codex non-interactively (after setup)

Drive Codex non-interactively with `codex exec` (the runtime's own backend uses
`codex exec --json --sandbox workspace-write --skip-git-repo-check`):

- **File writes need a write sandbox** — pass `--sandbox workspace-write` so Codex can
  create/edit files in the workspace without an interactive approval stop.
- **Pick the model** — Codex only uses **OpenAI** models. Default to OpenAI's strongest
  coding tier via `--model` (see `coding-router` Step 4); don't run a hard build on the
  economy default.
- **Default to LIVE STREAMING** for builds/multi-file/long work via **`cli_mirror`**:

```
cli_mirror({ command: "cd $HOME/.1p/workspaces/main/<app> && codex exec --sandbox workspace-write --skip-git-repo-check --model '<best-openai-coding-model>' 'Build a ... app'" })
```

Or start a harness agent on Codex (`acp-router`: `teammate` start with `agentId: "codex"`), which approves Codex's own permission prompts with "allow once". **A harness agent's session gets its model from the platform** (the agent's own default when its settings name one, else the catalogue's recommended OpenAI coding model, with high reasoning applied through a separate ACP session option; operator-overridable via a `scope=harness:codex` routing rule — see `config-routing` → "Coding-harness model selection"), so you don't pass `--model` there: change a session's model with the chat's model picker or `/acp model`. The `--model` above is for the direct-CLI verify path.

## On a paired computer

Codex runs on one of the operator's own computers paired through Sidekick as a harness agent whose machine is that computer, which only the operator sets, on the agent's page (`ui-agents`). Arc starts Codex's adapter there over Sidekick and speaks to it as to one on this machine. `machines-sidekick` has the flow; this is Codex's part of it. A server reached over ssh runs it the same way once Sidekick runs there, paired as a computer.

- **Its account works there as here.** On Arc's own provider Arc writes Codex's settings home for it (`CODEX_HOME`) in Arc's own folder on that computer, `~/.player-one/harnesses/codex`, before each start, and Codex calls its models at this installation's public address with the session's own key. On **Its own login** the person signs Codex in on that computer (`codex login`).
- **The computer runs Linux or macOS,** its Sidekick connection is in Full access, and it has Node 18 or later with `npx` on its PATH: the adapter is fetched through `npx` and brings its own Codex. Windows is refused for now.
- **It has the Player One MCP there too,** through the same bridge: Sidekick carries the bridge's lines to Arc over its connection, and no key that opens Arc's tools goes to the computer. A Sidekick too old to carry them refuses the start with a sentence to update it.
- **Codex's sandbox** needs unprivileged user namespaces, which Ubuntu 24.04 refuses by default (`kernel.apparmor_restrict_unprivileged_userns = 1`); then every command Codex runs fails ("the shell wrapper failed"). The operator's `computer` reach runs it without the sandbox.

## After setup

- For the *working method* once it is running, see `codexish`.
- A Codex session Arc starts reports with `manager_respond`, searches with `context_search` and journals its work, through Player One's MCP; `acp-router` says how its starter answers.
- At an account's limit Arc moves a session on Arc's account to the next account in its list or waits, as Admin › Harnesses says (`ui-harnesses`).

## Do not

- **Don't hand-edit `1p.json`**: use `harness_setup`.
- **Don't sign the harness in yourself** (`codex login`): a ChatGPT sign-in is the operator's, on Accounts, and Arc projects it.

## Linked skills

| When you... | Read |
|---|---|
| Decide whether a coding job belongs here at all | `coding-router` (Step 4 = harness models) |
| Start a harness agent on Codex once it's set up | `acp-router` |
| Run it on one of the operator's own computers paired through Sidekick, or on a server running Sidekick | `machines-sidekick` |
| Work *like* Codex (method/craft) | `codexish` |
| Understand persistent installs | `toolbox` |
