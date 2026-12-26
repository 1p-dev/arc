---
name: player-one-models-auth
description: "Which LLMs the platform can run, how the operator authenticates with providers, and how to change the model per session, per agent, or platform-wide."
metadata:
  player-one:
    emoji: "🔑"
disable-model-invocation: true
---

# Models and authentication

Arc is model-agnostic. The operator connects provider accounts, and any agent can run on any provider. Agents can swap models per session on the fly.

## Supported providers

The platform runs on 30+ providers. The ones most commonly used:

| Provider | Typical auth | Notes |
|----------|-------------|-------|
| **Anthropic** | Paste token or browser OAuth (PKCE) | Claude Opus / Sonnet / Haiku |
| **OpenAI / Codex** | Paste token or browser OAuth | GPT-5.x family |
| **OpenRouter** | Token | Aggregator — routes to many backends |
| **Google (AI Studio)** | Token or CLI | Gemini 3.x / 2.5 |
| **Google Vertex** | CLI or service account | Enterprise Gemini |
| **xAI** | Token | Grok family |
| **Amazon Bedrock** | Bedrock API key (with its region), or the server's own AWS credentials | Claude 5.5, GLM 5.3, Nova 2 Lite, Mistral Large 3, DeepSeek V3.2 at Bedrock's prices |
| **Custom OpenAI-compatible** | API key + base URL | For self-hosted or niche endpoints |

The operator connects providers through **Admin → Accounts & Pools**. Freshness filtering hides superseded / old models so the picker only shows models the operator is likely to actually run today.

## Authentication methods

Four paths depending on the provider:

- **Paste token.** The operator copies a key from the provider's dashboard and pastes it into the UI.
- **Browser OAuth.** Redirect to the provider's sign-in page; no raw key ever touches the platform.
- **CLI auth.** Run a CLI command in a terminal; some providers support this for service-account-style access.
- **Custom endpoint.** Add an OpenAI-compatible provider with a base URL + key in Admin → Accounts & Pools; its models are live-discovered from the endpoint.

Credentials live in the per-agent **auth-profiles** store (`auth-profiles.json`), shared by default across agents so they stay consistent, never inline in `1p.json`. Tokens auto-refresh before expiry; expired tokens can be refreshed manually from the UI.

## Changing the model

Three scopes for switching models, lowest wins:

1. **Session** — in chat, type `/model provider/model-id`. Takes effect immediately for the current conversation.
2. **Agent** — the agent's page, Settings → Models. Every new session for that agent uses this model.
3. **Global default** — Admin → Routing & Models → Chat & Rules. The fallback for agents with no override.

The **Model picker** in the chat composer is the fastest way to browse. Search by name, filter by provider, pick a model, done. A cookie toggle enables Google Vertex entries for operators who use enterprise Gemini.

## Reasoning models

For models that emit reasoning content (thinking blocks, `<think>` tags), the platform extracts the reasoning and shows it in the web UI: the sentence it is on appears on the reply's progress line while the reply runs, and the whole of it is kept in the progress log the **steps** chevron opens afterwards. The final answer is what the user sees; the reasoning is there if they want it.

## Credential testing

The **Passthrough** agent is a bare LLM relay — no system prompt, no tools. Admin → Accounts & Pools uses it to send a minimal probe to each connected provider and confirm credentials work. This lets the operator verify a provider without committing an agent to it.

## Onboarding

On first run the platform blocks the UI until at least one provider has valid credentials. Once a provider is connected, onboarding moves on to the user bootstrap (name, preferred language, timezone, how they work). After that the platform is fully open.

## Creative compositions

- **Mix models per agent.** Put the coder on a strong reasoning model, put the writer on a model you prefer for prose. Strengths-based routing picks the right agent; each runs on the model that suits them.
- **Session-override for experiments.** Try a new model for a specific conversation with `/model`, without changing the agent's default.
- **Provider failover.** Connect multiple providers. If one is down, switch the agent's default model and keep working.
- **Account off switch.** An individual account can be turned off on the Accounts page -- for a duration or until turned back on -- without signing it out; the other accounts carry the work meanwhile. It reads as a red "Off" and only the operator can lift it.
- **Cost-aware defaulting.** Set a cheap default globally; switch to a premium model per session when the task warrants it.

## Related skills

- `player-one-agents` — set per-agent models
- `player-one-gateway` — underlying RPCs the model picker uses
- `things-we-can-do` — high-level feature discovery
