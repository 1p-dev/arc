---
name: codex-setup
description: "Install and set up OpenAI Codex on this instance as a coding harness: install the codex CLI, enable the ACP runtime with oc_acpx_setup, connect the operator's OpenAI or Codex account with their permission, verify with oc_acp_test; then run it headless with codex exec (write sandbox, streaming through cli_mirror, model choice). Also installs and starts it on another machine with no sign-in there, a server in machines or one of the operator's own computers paired through Sidekick (PC, Mac, Linux), through this installation's LLM endpoint with the seat's key and Codex's own tools (patch tool, team, search) intact, which needs the operator's switch Let agents make seat keys. For install, set up, connect or headless codex exec requests; launching sessions on a working harness is acp-router. Sibling of claude-code-setup."
metadata:
  player-one:
    emoji: "⌁"
tier: deferred
tags: [coding, codex, openai, setup, install, acp, acpx, onboarding, harness]
disable-model-invocation: true
---

# Codex setup

Get OpenAI Codex working on this instance, on demand. It is **off until set up** —
nothing is installed or enabled for a tenant until the user asks. Once done, the login
persists on the durable disk, so this is a one-time setup per account.

Same four steps as `claude-code-setup`, different package and account. The runtime
layer (acpx) and the `oc_acpx_setup` / `oc_acp_test` tools are shared by all harnesses;
only the install package and which account you connect differ.

## What "working" needs (three things)

1. **The CLI is present** — the `codex` binary.
2. **The ACP runtime is enabled** — the bundled `acpx` plugin + `acp` config.
3. **Codex is authenticated** — the user's OpenAI/Codex account.

acpx (the shared ACP layer) is **baked into the image**, so you never install it. You
install only the `codex` CLI, sudo-free.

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

### 2. Enable the ACP runtime

```
oc_acpx_setup({ agent: "codex" })
```

Idempotently turns on the acpx runtime + `acp` config via the sanctioned writer (never
hand-edit `1p.json`). **Read its `nextStep`** — it says exactly what's left.
A first-time enable needs a runtime restart, which the runtime schedules itself and
defers while runs are in flight (up to 5 minutes): `backendRegistered: false` means
"written, waiting for that restart", and ACP spawns fail until it lands. Wait for it
(re-run setup until `backendRegistered: true`) before telling the user it works.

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

- **PASS** (`ok: true`: a normal model reply AND `backendRegistered: true`) → done.
  Tell the user Codex is ready.
- **`backendRegistered: false`** → the login works but the runtime has not loaded the
  ACP runtime yet (the restart from step 2 has not landed). Wait, then re-test. Not a pass.
- **Auth error** → the login isn't valid; ask permission and have them **reconnect** their
  OpenAI/Codex account (re-provisions `~/.codex/auth.json`), then re-test.
- **acpx not found / CLI missing** → go back to step 1/2 (the `nextStep` from
  `oc_acpx_setup` says which).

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

Or run it through the ACP runtime (`coding-router` → `acp-router`, `agentId: "codex"`),
which applies acpx's own permission policy. **On the ACP runtime path the platform now
resolves and injects the model for you** (the catalogue's recommended OpenAI coding model,
with high reasoning applied through a separate ACP session option; operator-overridable via a `scope=harness:codex` routing rule — see
`config-routing` → "Coding-harness model selection"), so you don't pass `--model` there. The
`--model` above is for the direct-CLI verify path.

## On another machine

Everything above is for this machine. On a server in `machines` (`machines-ssh`), Codex signs in to nothing: it is pointed at this installation's LLM endpoint with the key made for your seat there, so the operator's ChatGPT or OpenAI account serves it from here. Codex goes through the endpoint as it is: the endpoint forwards a request for an OpenAI or ChatGPT model untouched, so Codex's own patch tool (`apply_patch`), its team (sub-agents), its search and its reasoning all work, and it needs no override of its model description or its features.

- **The operator's switch must be on:** **Let agents make seat keys** on **Admin > API keys** (`gateway.apiKeys.seatKeys`). When it is off, `machines seat_key` answers `switch_off`: tell the operator that to run Codex on that machine you need a key for your seat there, and ask them to turn the switch on, which lets agents make a key that works only while they hold a seat and for a day at most. Do not look for another key.
- **Install it there,** sudo-free, through `machines get`'s command, with `PATH` set in each command (ssh does not read the account's profile). Node 18 or later first, as `claude-code-setup` "On another machine" shows; then `'export PATH="$HOME/.local/node/bin:$PATH"; npm i -g --no-fund --no-audit @openai/codex && codex --version'`. The download is large (several hundred MB): run it in the background on the server (`nohup ... > ~/npm-codex.log 2>&1 &`) and read the log, rather than holding one command open for it.
- **Choose the model** from the endpoint's own list (`GET /proxy/openai/v1/models`), for example a ChatGPT plan's `openai-codex/<model>`: the catalogue's coding pick for real work, the smallest for a quick check. Pick one Codex bundles (`codex debug models --bundled` lists its slugs): Codex finds its own description of the model by the last part of the name, so `openai-codex/gpt-6-luna` is read as `gpt-6-luna`. For a model Codex does not bundle it warns `Model metadata ... not found` and falls back to a plain description with fewer tools.
- **Write `~/.codex/config.toml`** (a file in your workspace piped into `'cat > ~/.codex/config.toml'`). Nothing in it turns a Codex tool off:

```toml
model = "<endpoint model id>"
model_provider = "p1"

[model_providers.p1]
name = "Arc"
base_url = "http://127.0.0.1:9/proxy/openai/v1"  # replaced on every run, below
env_key = "P1_SEAT_KEY"
wire_api = "responses"

[analytics]
enabled = false
```

  No key is in it: `env_key` names the variable Codex reads it from.
- **Start it** with the command `machines seat_key` gives, after taking the seat. The endpoint's port on the server is the seat's own, so the base URL is given on each run:

```
'export PATH="$HOME/.local/node/bin:$PATH"; mkdir -p ~/work/<task> && cd ~/work/<task> && P1_SEAT_KEY="$P1_SEAT_KEY" codex exec -c "model_providers.p1.base_url=\"$P1_ENDPOINT/proxy/openai/v1\"" --sandbox workspace-write --skip-git-repo-check "<the task>"'
```

- **Codex's sandbox** needs unprivileged user namespaces, which Ubuntu 24.04 refuses by default (`kernel.apparmor_restrict_unprivileged_userns = 1`); then every command Codex runs fails ("the shell wrapper failed"). In an account kept for this work, run with `--sandbox danger-full-access` instead, and say so to the operator.
- **When it is done,** give the seat back (`lock` release): the key stops at once. Ending the command ends Codex on the server, at once on a clean close and, after a network break, once the server notices (`machines-ssh`).

## On a paired computer

On one of the operator's own computers paired through Sidekick, Codex signs in to nothing either: it calls this installation's public endpoint with your seat's key, served from Codex's list on Admin > Harnesses. `machines-sidekick` has the flow (the computer, the seat, `machines seat_key` with `harness: "codex"`, the run and its end); this is Codex's part of it.

- **The operator's switch:** seat keys need **Let agents make seat keys** on **Admin > API keys**; when it is off, ask the operator as `machines-sidekick` says.
- **Install it, with the person's ok:** `npm i -g @openai/codex` on any system with Node 18 or later; on a Mac `brew install --cask codex` does too. `codex --version` checks it.
- **Give it the provider on its command line,** so the person's own settings and sign-in in `~/.codex` are left as they are. Codex reads the key from `P1_SEAT_KEY`, which the exec's `env` sets. No value needs quotes, so the command is the same in PowerShell and in bash; run it with stdin closed (`machines-sidekick`):

```
codex exec -m <endpoint model id> -c model_provider=p1 -c model_providers.p1.name=Arc -c model_providers.p1.base_url=<publicEndpoints.openai> -c model_providers.p1.env_key=P1_SEAT_KEY -c model_providers.p1.wire_api=responses -c analytics.enabled=false --skip-git-repo-check --sandbox workspace-write "<the task>"
```

- **Its reports:** add `mcp.codex` to the command: it approves only the seat's tools by name, and keeps `P1_SEAT_KEY` out of Codex's shell commands.
- **The model** is one the endpoint lists, chosen as "On another machine" says: one Codex bundles.
- **Codex's sandbox** keeps it to the task's folder. Where it cannot start (every command fails), use `--sandbox danger-full-access` in a folder for the task, with the person's ok.

## After setup

- A Codex session Arc starts is connected to Player One's MCP and told on its first prompt: "To report to whoever started you, or ask them something, call `manager_respond` on the Player One MCP. Use it for results and real blockers, not progress chatter. Before each new step, search with `context_search` on the same MCP." Nothing to set up; `acp-router` says how its starter answers.
- A Codex session Arc starts on this machine calls its models through Arc's own endpoint when, as it starts, Arc holds a ChatGPT sign-in (or another plan account) for it, with a key of its own for that session, and keeps that for the session's life: Arc keeps the session on one account, and at that account's limit moves it to the next or waits for the reset, as the routing rule for scope `harness:codex` says (`onLimit`, Admin, Harnesses). The accounts it may use are its own list (Admin, Harnesses, or the `harness_pools` tool): ChatGPT sign-ins are in it by themselves, and a key that bills per token only when the operator puts it there; the list's order is the order they are tried in. With no plan account in Arc, Codex uses its own login, as before. Nothing to set up; `oc_acp_test` still checks its own login.
- A key it needs reaches it as a file, not as text: the operator grants the key to the harness (`vault-use`), the `teammate` start names it in `keys`, and the first prompt names the environment variable that holds the file's path. The file stays at that path while the session lasts. Nothing to set up here.

## Do not

- **Don't hand-edit `1p.json`** — use `oc_acpx_setup`.
- **Don't connect their account without an explicit yes** this turn.
- **Don't install acpx** — it's baked. Only the `codex` CLI installs on demand.
- **Don't expect a non-OpenAI model** — Codex uses its own provider only.

## Linked skills

| When you... | Read |
|---|---|
| Decide whether a coding job belongs here at all | `coding-router` (Step 4 = harness models) |
| Launch Codex once it's set up | `acp-router` |
| Run it on a server in `machines`, with the seat's key | `machines-ssh` |
| Run it on one of the operator's own computers paired through Sidekick | `machines-sidekick` |
| Work *like* Codex (method/craft) | `codexish` |
| Understand persistent installs | `toolbox` |
