---
name: models-providers
description: "The map and single entry for everything to do with models and providers at runtime: list or search the model catalogue, see which providers are connected, check what model you are running on (and the account/plan behind it), switch this session to another model, fix a stale or wrong model/provider view, and report model costs. Activate when the user says: what models are available, list models, which providers do we have, what model are you / am I on, switch model, change to Opus / GPT / Grok / Gemini, use a different model, model catalogue, is the provider down, model looks wrong. Load this first; it carries the tool surface and names the child skill to load for detail."
tier: core
tags: [models, providers, routing, map, catalogue, switch, model, account, plan, search]
metadata:
  openclaw:
    emoji: "\U0001F9ED"
    always: false
disable-model-invocation: true
---

# Models & providers — the runtime surface

Everything an agent needs to see and steer what this instance runs on. Load the
tools once: `tools_load({ toolsets: ["models-providers"] })`, then continue.

## The three tools

- **`models`** — the catalogue and the switch.
  - `action: "list"` (default): every model the instance can run, grouped by
    provider, with context window, reasoning/vision flags, whether the provider
    has a credential (`connected`), and what THIS session is currently on
    (`current`). Narrow with `provider` (exact id, e.g. `anthropic`,
    `openai-codex`, `xai`) and/or `search` (substring across provider and model
    ids/names, e.g. `"opus"`, `"grok"`).
  - `action: "switch", model: "provider/model-id"` (or a bare id from the list,
    or `"default"` to clear the override): switches THIS session — the same
    validated path as the operator's model picker, so disallowed ids are
    refused, the UI updates live, and the change applies from the next run.
- **`whoami`** — current identity in full: live model + provider, context-window
  fullness, and the signed-in subscription account behind it (email, plan, org).
- **`providers_info`** — every configured provider and the account behind each
  OAuth subscription (the same data the settings UI shows).

The natural order when the operator asks "what can we run?": `providers_info`
(or `models` list) for the provider picture, then `models` with `provider`/
`search` to drill into one provider's models.

## Connecting a provider for the operator

When the operator wants to add an OpenAI-compatible or Ollama provider and gives
you its API key in chat, you can connect it yourself with the **`providers`** tool
(main/owner only — `tools_load({ tools: ["providers"] })`):

- `action: "discover"` with `baseUrl` (+ `apiKey`, `apiType`): fetch the endpoint's
  live model list. Writes nothing — show the operator what came back.
- `action: "connect"` with `name`, `baseUrl`, `apiKey` (+ `apiType`): save the
  connection (live discovery stays on) and store the key securely in auth-profiles
  (never in config).

Discover first, show the models, let them pick or take all, then connect. The key
is theirs: only ever use one the operator gave you here — never invent or look one
up. OAuth / subscription providers (Claude, ChatGPT, etc.) still sign in through the
browser; this tool is for API-key endpoints.

## Switching — the way we do it here

- Switch only when the operator asks, or when the task clearly needs it (e.g.
  the target needs vision and the current model has none) — and say what you
  changed. It is the operator's picker you are driving.
- You can only switch your own session. Other sessions belong to their owners.
- Check `current.contextPct` (or `whoami`) before moving to a model with a
  smaller context window; the tool warns if the live prompt won't fit, and a
  forced compaction on the very next run is rarely what the operator wanted.
- Every model in the catalogue is a frontier model that can drive agentic work
  — the differences are fit (speed, reasoning depth, window, vision), not a
  capability floor.

## Which skill owns what

| Task | Load |
|---|---|
| Account/plan detail behind the current model, subscription vs API-key economics | `who-am-i` |
| Model or provider looks WRONG: retired model still listed, "Unknown model", credential not taking effect, whole provider failing (outage check) | `heal-models-providers` |
| Edit `models.*` in `openclaw.json` (add a provider/model on disk) | `config-models` (via `config-safety` — this config section has caused crash-loops) |
| Where token spend goes: find the heavy sessions/jobs, decide if Fold, a schedule, or the model is the cause, and cut the bill | `model-usage` |

Pick the one that matches and load it with `skills_load`. Each owns its own
rules — this router does not repeat them.
