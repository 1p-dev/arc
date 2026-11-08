---
name: codex-setup
description: "Install and set up OpenAI Codex on this instance as a coding harness, in chat through acpx and as the codex CLI: install it, enable the ACP runtime, connect the user's OpenAI or Codex account with their permission, and verify. Triggers: set up or install Codex, use Codex here, connect Codex, enable the Codex coding agent."
metadata:
  player-one:
    emoji: "⌁"
    summary: "Install and set up OpenAI Codex on this instance as a coding harness: install the codex CLI, enable the ACP runtime with oc_acpx_setup, connect the operator's OpenAI or Codex account with their permission, verify with oc_acp_test; then run it headless with codex exec (write sandbox, streaming through cli_mirror, model choice). For install, set up, connect or headless codex exec requests; launching sessions on a working harness is acp-router. Sibling of claude-code-setup."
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
| Work *like* Codex (method/craft) | `codexish` |
| Understand persistent installs | `toolbox` |
