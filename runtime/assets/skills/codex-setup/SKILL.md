---
name: codex-setup
description: "Install and set up OpenAI Codex on this instance as a coding harness: install the codex CLI, turn on ACP with harness_setup, connect the operator's OpenAI or Codex account with their permission, verify with oc_acp_test; then run it headless with codex exec (write sandbox, streaming through cli_mirror, model choice). Also what Codex needs on one of the operator's own computers paired through Sidekick (Linux or macOS), where a harness agent the operator set to that computer runs it on its own sign-in there. For install, set up, connect or headless codex exec requests; starting a harness agent on a working harness is acp-router. Sibling of claude-code-setup."
metadata:
  player-one:
    emoji: "⌁"
tier: deferred
tags: [coding, codex, openai, setup, install, acp, onboarding, harness]
disable-model-invocation: true
---

# Codex setup

**To get Codex to do something, start the harness agent `codex` with `teammate` (`acp-router`)**, or one made on Codex that fits the work. It is on every installation and calls models through Arc's own account, so it needs no sign-in of its own. Come here when that start fails saying what is missing, for an agent set to its own login, or for headless `codex exec`.

Get OpenAI Codex working on this instance, on demand. It is **off until set up** —
nothing is installed or enabled for a tenant until the user asks. Once done, the login
persists on the durable disk, so this is a one-time setup per account.

Same four steps as `claude-code-setup`, different package and account. Arc's own ACP client and the `harness_setup` / `oc_acp_test` tools are shared by all harnesses; only the install package and which account you connect differ.

## What "working" needs (three things)

1. **The CLI is present**: the `codex` binary, for `codex exec` and the setup checks. A session Arc starts runs the Codex its adapter bundles (`npx -y @agentclientprotocol/codex-acp@1.13.1`, Codex 0.156.1), not the one on PATH.
2. **ACP is on**: the `acp` config, which `harness_setup` turns on.
3. **Codex is authenticated** — the user's OpenAI/Codex account.

Arc's ACP client is part of the gateway and is ready when it starts, so there is nothing to install or restart for it. You install only the `codex` CLI, sudo-free.

## The flow

### 1. Install the `codex` CLI (if missing)

Persistent and sudo-free. It lands in the configured tools directory and survives restarts:

```bash
command -v codex || npm i -g @openai/codex
codex --version
# Codex sends anonymous usage analytics to OpenAI by default and has no env
# opt-out; seed the config-file opt-out (kept as-is if the section already exists):
mkdir -p ~/.codex
grep -qs '^\[analytics\]' ~/.codex/config.toml || printf '\n[analytics]\nenabled = false\n' >> ~/.codex/config.toml
```

(See `toolbox`.) Skip if `codex --version` already works, but still make sure the
`[analytics]` opt-out above is in place.

### 2. Turn on ACP

```
harness_setup({ agent: "codex" })
```

Idempotently turns on `acp.enabled` and `acp.dispatch.enabled` via the sanctioned writer (never hand-edit `1p.json`) and projects Arc's Codex sign-in into `~/.codex/auth.json`. It needs no restart. **Read its `nextStep`**: it says exactly what's left. `cliInstalled: false` means step 1 is still to do.

### 3. Connect the user's OpenAI/Codex account — ASK PERMISSION FIRST

Codex runs on the user's OpenAI/Codex (ChatGPT) subscription. **Always ask permission
before wiring an account into the coding harness — even if OpenAI is already connected for
models.** Tell, don't quiz:

> To let Codex run here, I'll connect it to your OpenAI/Codex account. It uses your
> ChatGPT/OpenAI plan. Shall I set that up? (yes/no)

On **yes**:
- If their **openai-codex** OAuth isn't connected, walk them through connecting it
  (Settings → connect Codex / the OAuth flow). Connecting **auto-provisions** the Codex
  login: the runtime projects the canonical `openai-codex` OAuth into `~/.codex/auth.json`
  (deriving the required `account_id` + `id_token` from the access token — the Codex schema
  needs them). **No manual `codex login`.** Live-verified: ChatGPT Pro → `codex exec` runs.
- If it's already connected, confirm and provision the login.
- It survives restarts (durable PVC home), like Claude Code.

Don't proceed without a yes.

### 4. Verify (the gate)

```
oc_acp_test({ agent: "codex" })
```

- **PASS** (`ok: true`: a normal model reply) → done. Tell the user Codex is ready.
- **Auth error** (`error` says codex is not authenticated) → the login isn't valid; ask permission and have them **reconnect** their OpenAI/Codex account (re-provisions `~/.codex/auth.json`), then re-test.
- **Any other `error`** → it names the real cause (for example an adapter npm could not fetch, or Codex's own usage notice); fix that, then re-test.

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

- A Codex session Arc starts is connected to Player One's MCP and told in its first instructions to report with `manager_respond`, to search with `context_search` before it starts a piece of work, and to journal its start and its end. Nothing to set up; `acp-router` says how its starter answers.
- A Codex session Arc starts on this machine calls its models through Arc's own endpoint when, as it starts, Arc holds a ChatGPT sign-in (or another plan account) for it, with a key of its own for that session, and keeps that for the session's life: Arc keeps the session on one account, and at that account's limit moves it to the next or waits for the reset, as the routing rule for scope `harness:codex` says (`onLimit`, Admin, Harnesses). The accounts it may use are its own list (Admin, Harnesses, or the `harness_pools` tool): ChatGPT sign-ins are in it by themselves, and a key that bills per token only when the operator puts it there; the list's order is the order they are tried in. With no plan account in Arc, Codex uses its own login, as before. Nothing to set up; `oc_acp_test` still checks its own login.
- A key it needs reaches it as a file, not as text: the operator grants the key to the harness agent (`vault-use`), the `teammate` start names it in `keys`, and the first prompt names the environment variable that holds the file's path. The file stays at that path while the session lasts. Nothing to set up here.

## Do not

- **Don't hand-edit `1p.json`** — use `harness_setup`.
- **Don't connect their account without an explicit yes** this turn.
- **Don't expect a non-OpenAI model** — Codex uses its own provider only.

## Linked skills

| When you... | Read |
|---|---|
| Decide whether a coding job belongs here at all | `coding-router` (Step 4 = harness models) |
| Start a harness agent on Codex once it's set up | `acp-router` |
| Run it on one of the operator's own computers paired through Sidekick, or on a server running Sidekick | `machines-sidekick` |
| Work *like* Codex (method/craft) | `codexish` |
| Understand persistent installs | `toolbox` |
