---
name: easy-gateway-usage
description: "What the top-bar 'gateway clients' indicator (the plug icon) shows, and how outside tools use Easy's LLM. Read this to explain client/token usage, the OpenAI-compatible completions endpoint, why Fold (memory) spends tokens, and how all of that relates to the provider usage indicators next to it. Activate on: what is the plug icon, gateway clients, who is using the gateway, why is Fold using tokens, what is the completions endpoint, explain the usage indicator, fold memory tokens."
metadata:
  openclaw:
    emoji: "🔌"
tier: deferred
tags: [gateway, usage, fold, memory, completions, providers, tokens]
disable-model-invocation: true
---

# Gateway clients and usage

The top bar has two kinds of indicator side by side. Keep the distinction clear when you explain them, because people conflate them:

- **Provider usage** (Claude / ChatGPT / Ollama / Grok chips) — *where* the tokens go: the upstream LLM providers, their rate-limit windows and token totals. This is the bill side.
- **Gateway clients** (the plug icon) — *who* is calling: the outside tools consuming Easy's LLM through its API. This is the consumer side.

This skill is for explaining the **gateway clients** side.

## What the completions gateway is

Easy exposes an OpenAI-compatible HTTP endpoint (`POST /v1/chat/completions`). It lets outside tools borrow Easy's already-configured LLM — same providers, same keys, same fallback — instead of each tool holding its own API key. A request runs as a normal single-turn agent call through a stripped-down "passthrough" agent (no system prompt, no tools), so the tool just gets a plain completion back.

It is **off by default** and treated as an operator-level surface (a valid gateway token is owner-level access), so it is meant to stay on a private network, not the open internet.

## Who the clients are

Anything that calls that endpoint is a "client", tagged so the indicator can attribute usage:

- **Fold (memory)** — the big one. Fold is Easy's memory system; it reads and indexes memory so the assistant can recall things. To understand how memory items relate to each other, it runs them through the LLM, and **that work consumes tokens**. Fold identifies itself (a `fold` tag), so it gets its own row and the plain-language description. If memory is busy indexing, the plug icon pulses and Fold's calls-per-minute climbs.
- **Other clients** — the `claw` CLI, the voice bot, or any ad-hoc API caller. They show up under their own User-Agent so you can see anything consuming gateway resources, not just Fold.

## What the indicator shows

Per client: calls and tokens over the last hour and last 24 hours, a live calls-per-minute when active, and an "active now" state that pulses the plug. The numbers are kept in memory on the gateway (no database), so the 24h view only reaches back as far as the gateway has been running — it is a live gauge, not an accounting ledger. For real billing history, point people at the provider usage chips and the Usage page.

## How to explain it (user-facing)

The person clicking "Explain this to me" is usually not a technician. Lead with the everyday version:

> The plug icon shows the outside tools using your assistant's AI. The main one is **Fold**, your memory — it uses the AI to make sense of how your saved notes and facts connect, and that uses up tokens like any other AI call. The chips to the left show those tokens landing on your AI providers (Claude, ChatGPT, etc). So: plug = who's using it, provider chips = where the cost lands.

Then, only if they want more, get into the completions endpoint and per-client tagging.

## Related skills

- `easy-gateway` — the WebSocket connection the UI/voice use (different from this HTTP endpoint).
- `easy-models-auth` — the provider credentials whose tokens these calls spend.
- `easy-memory-search` / `easy-context-search` — what Fold's memory actually does with that LLM work.
