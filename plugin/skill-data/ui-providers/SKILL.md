---
name: ui-providers
description: "The Settings → Providers tab: the connected AI services (sign-in status, which account/plan each is on, provider order that picks the default model), and what you can and cannot do for the operator. The models-providers skill covers the runtime model/provider surface, the config-routing skill covers how provider order sets the default, the heal-models-providers skill fixes stale model lists, the who-am-i skill reads accounts."
parent: ui-settings
metadata:
  openclaw:
    emoji: "\U0001F50C"
disable-model-invocation: true
---

# Settings → Providers

Where the operator connects the AI services their agents run on. One card per connected provider: how it is signed in (a subscription account or an API key), its default model, the signed-in account and plan, and per-card test / refresh / remove controls. The cards are drag-ordered, and that order matters: the first provider's flagship is the model everything falls back to when no rule or default chain applies (the `config-routing` skill has the precedence).

## Acting on this tab

The tools for this surface are the `providers_info` tool (every connected provider, its credential status, and the full signed-in account / subscription / plan detail), the `whoami` tool (which provider and account the current run is on), the `models` tool, and the `routing` tool. If they answer `unavailable_for_agent`, this agent's role excludes the provider surface -- say so, do not improvise.

The operator already sees the cards, so lead with what they do not show: a plan tier, an expiring sign-in, a provider configured by environment only. The `providers_info` tool has that detail.

## What is the operator's to do, not yours (partial coverage)

Sign-in and ordering happen in the browser, and you cannot do them for the operator:

- **Connecting / signing in** -- only OAuth / subscription sign-in (Claude, ChatGPT, xAI subs, etc.) is the operator's: that click runs in the browser and no tool can do it. For everything ELSE -- any provider that takes a pasted API key/token -- if the operator gives you the key in chat you CAN connect it yourself with the `providers` tool (`tools_load({ tools: ["providers"] })`):
  - `available` -- the connectable catalogue (every installed provider type, read live, plus a "custom" option). `connectableByAgent: false` marks the OAuth ones you must hand to the operator.
  - `connect` a KNOWN provider: pass `provider`=<id from `available`> + the key. Its models come from the curated catalogue. To add a SECOND account for the same provider, pass a distinct `label` (e.g. "work") -- accounts coexist and fail over.
  - `connect` a CUSTOM OpenAI-compatible / Ollama endpoint: pass `name` + `baseUrl` (+ `apiType`); `discover` first to show the live models, then `connect` (saved with discovery on, so the list stays live).

  This is the same thing the add screen does by hand. Nobody hand-types model ids. Only ever use a key the operator gave you here -- never invent or fetch one.
- **Re-ordering** -- the operator can drag the cards, and you can set the same order yourself with the `routing` tool's `set_provider_order` action. Either way it changes which provider's flagship becomes the implicit default; work out the order from what the operator describes, then apply it.

## Stale models, cooldowns, "Unknown model"

When the model list looks wrong after a sign-in or plan change, that is a cache, not a routing problem: the `heal-models-providers` skill covers it and the `oc_flush_model_caches` tool clears it (the same flush as the Site tab's "Flush Caches" button). The page re-reads provider order and refreshes account detail on its own when those change, so a fix you make shows without a reload.

## Deep material

- The `models-providers` skill -- the runtime models/providers surface: listing the catalogue, checking which account is live, switching a session's model.
- The `who-am-i` skill -- reading the account, plan, and subscription fields.
- The `heal-models-providers` skill -- catalogue / cache / outage and cooldown recovery.
- The `config-routing` skill -- how provider order produces the default chain, and the `routing` tool for changing model choice directly.

Talk to the operator about "which AI services are connected" and "which account is signed in", not credentials and profiles, unless they go technical first.
