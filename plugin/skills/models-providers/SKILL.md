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

Everything an agent needs to see and steer what this instance runs on. It runs
on the `models-providers` toolset.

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

When the operator wants to add an OpenAI-compatible or Ollama provider, connect
it with the **`providers`** tool (main/owner only). This is the ONLY path:
**never** hand-write `models.providers` via `config-models` / `site_admin` to add
a provider — that restarts the gateway and is exactly the path this replaces.

**If they don't know the base URL, find it — don't make them hunt.** You carry
the technical knowledge here (same rule as `provider-setup`). Almost every
OpenAI-compatible service publishes a stable `/v1` base URL; pull it from what you
know or a quick web search, then tell the operator the one you'll use. Common
endpoints:

| Provider | Base URL |
|---|---|
| xAI (Grok) | `https://api.x.ai/v1` |
| OpenRouter | `https://openrouter.ai/api/v1` |
| Groq | `https://api.groq.com/openai/v1` |
| Together | `https://api.together.xyz/v1` |
| Fireworks | `https://api.fireworks.ai/inference/v1` |
| DeepInfra | `https://api.deepinfra.com/v1/openai` |
| Mistral | `https://api.mistral.ai/v1` |
| Ollama (local) | `http://localhost:11434/v1` |

For anything not listed, web-search "`<provider>` OpenAI compatible base URL" —
that lookup is your job, not the operator's. Then ask them for just the API key,
and **use it to test the connection**: the `discover` call below IS the test —
models back means the URL and key are good; nothing back means a wrong URL or key,
so fix and retry rather than giving up.

The recipe:

1. Collect the key with `user_prompt` (a **secret** field). It returns a native vault reference, not the raw key. Pass that reference straight to the trusted tool as `credentialRef`; never resolve it yourself.
2. `action: "discover"` with `baseUrl` (+ `credentialRef`, `apiType`): fetches the endpoint's
   live model list. Writes nothing — show the operator what came back. If it returns
   NONE, that is an auth or URL problem (wrong key / wrong base URL): fix it and retry.
   It is NOT a reason to fall back to config.
3. `action: "connect"` with `name`, `baseUrl`, `credentialRef` (+ `apiType`): saves the
   connection, stores the key in the encrypted vault, grants `provider:<id>` use-only
   access and leaves only a native vault reference in auth-profiles. A `status: ok`
   **is** success: the provider is connected.
4. Verify with the model catalogue or `providers action: "list"`. The same native reference can be used for discovery and connect; neither action exposes or consumes it. These trusted server-side actions do not open an agent broker session.

Verify with the `models` catalogue or the `providers` `action: "list"` (the store) —
**not** `providers_info`, which reads onboarding status and will not show a freshly
connected custom provider, so it looks falsely "missing". The model list is discovered
live and appears within a short refresh (`oc_flush_model_caches` to see it at once).

Only ever use a key the operator gave you here — never invent or look one up. OAuth /
subscription providers (Claude, ChatGPT, etc.) still sign in through the browser; this
tool is for API-key endpoints.

A custom connection gives you that endpoint's **chat** models. **Image generation is
adapter-bound** — a custom connection only does images if the service speaks the
OpenAI Images API (then `image_generate` with `model: "<connection>/<model>"` works via
a generic adapter); otherwise it's chat-only. Don't promise image gen for an arbitrary
service — see the `image-generation` skill.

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

## Calling Easy models from an external app — the proxy endpoints

When a user asks how to call this instance's models from their own app or script, the gateway exposes thin native-protocol proxy endpoints: no agent turn, the request goes straight upstream using Easy's stored provider credentials. Point their SDK at the gateway origin with one of these base URLs:

- **OpenAI-compatible**: `<gateway-origin>/proxy/openai/v1` — `POST .../chat/completions`, `GET .../models`.
- **Anthropic-compatible**: `<gateway-origin>/proxy/anthropic/v1` — `POST .../messages`, `GET .../models`.

Auth is a tenant API key (prefix `ek_`) with the `completions` scope, sent as `Authorization: Bearer ek_...` (Anthropic clients can send it as `x-api-key`). Keys are created and revoked in the web UI at `/manage/endpoints`, with optional expiry; the full key is shown once at creation. You can explain all of this and link the page, but creating or revoking keys is operator-only in the UI.

Each endpoint serves only models of its own protocol from the catalogue, and only when the tenant has credentials for the provider: the Anthropic endpoint covers Anthropic and Kimi models; the OpenAI endpoint covers xAI, Z.AI, Moonshot, OpenRouter, OpenAI and any custom OpenAI-compatible providers. `GET .../models` lists exactly what the caller may use. Request bodies take a bare model id, or the `provider/model` form to disambiguate when a bare id matches more than one provider.

OAuth caveats: Anthropic subscription (Claude OAuth) models ARE proxied — the gateway applies the required Claude Code request conventions automatically — but in rare cases Anthropic rejects automated-looking traffic with a 400 about extra usage or plan limits, which is passed through verbatim. Codex (ChatGPT OAuth) and Google OAuth models are not available on these endpoints.

The older `/v1/chat/completions` passthrough (an agent turn, not a direct proxy) still works unchanged, but the proxy endpoints are the recommended path for external apps.

## Which skill owns what

| Task | Load |
|---|---|
| Account/plan detail behind the current model, subscription vs API-key economics | `who-am-i` |
| Model or provider looks WRONG: retired model still listed, "Unknown model", credential not taking effect, whole provider failing (outage check) | `heal-models-providers` |
| Edit `models.*` in `openclaw.json` (add a provider/model on disk) | `config-models` (via `config-safety` — this config section has caused crash-loops) |
| Where token spend goes: find the heavy sessions/jobs, decide if Fold, a schedule, or the model is the cause, and cut the bill | `model-usage` |

Pick the one that matches and load it with `skills_load`. Each owns its own
rules — this router does not repeat them.
