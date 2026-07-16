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

Where the operator connects the AI services their agents run on. One card per connected ACCOUNT (a provider with two subscriptions shows two cards), each showing how it is signed in (a subscription account or an API key), its default model, the signed-in account and plan, and per-card test / refresh / remove controls. A provider's accounts render as ONE linked group -- merged cards with chain-link dividers, and a one-off notice above the list explaining the failover -- so dragging across providers moves the whole group. The cards are drag-ordered, and that order matters on two levels: cross-provider, the first provider's flagship is the model everything falls back to when no rule or default chain applies (the `config-routing` skill has the precedence); within one provider, dragging its account cards sets the account FAILOVER order -- the order the fallback engine tries the accounts when one is rate-limited or on cooldown. The failover is strictly per-account: the engine rotates to the next account under ITS OWN name, it never quietly serves one account's traffic on another's credentials, and only when every account of the provider is out does the model chain move to another model.

## Acting on this tab

The tools for this surface are the `providers_info` tool (every connected provider, its credential status, and the full signed-in account / subscription / plan detail), the `whoami` tool (which provider and account the current run is on), the `models` tool, and the `routing` tool. If they answer `unavailable_for_agent`, this agent's role excludes the provider surface -- say so, do not improvise.

The operator already sees the cards, so lead with what they do not show: a plan tier, an expiring sign-in, a provider configured by environment only. The `providers_info` tool has that detail.

## What is the operator's to do, not yours (partial coverage)

Sign-in and ordering happen in the browser, and you cannot do them for the operator:

- **Connecting and removing** -- you own the FULL lifecycle of any API-key / custom provider (connect AND remove) with the `providers` tool; the only part reserved for the operator is OAuth / subscription sign-in AND sign-out (Claude, ChatGPT, xAI subs, etc.) -- those run in the browser and no tool can do them:
  - `available` -- the connectable catalogue (every installed provider type, read live, plus a "custom" option). `connectableByAgent: false` marks the OAuth ones: hand BOTH their connect and their removal to the operator.
  - `connect` a KNOWN provider: pass `provider`=<id from `available`> + the key. Its models come from the curated catalogue. A distinct `label` (e.g. "work") adds a SECOND account -- accounts coexist and fail over in the account order (see `set_order`).
  - `set_order` -- reorder a provider's accounts (the failover order). Pass `provider`=<id> + `order`=its account ids (`<provider>:<label>`, seen in `list`'s `accounts`) in the priority you want; first is tried first. Omit `order` to just read the current accounts + order. This writes the same auth-profiles order the fallback engine reads, so it is exactly what dragging the account cards does. Provider-level order (which brand is default) is the `routing` tool's `set_provider_order`, NOT this.
  - `connect` a CUSTOM OpenAI-compatible / Ollama endpoint: pass `name` + `baseUrl` (+ `apiType`); `discover` first to show the live models, then `connect` (saved with discovery on, so the list stays live).
  - `disconnect` -- fully remove a connected provider: pass `provider`=<id from `list`> (built-in or custom). It deletes the provider's row from the providers store AND its API key from auth-profiles, so the provider leaves this list + the model picker LIVE and no longer shows as configured anywhere (no leftover key for `hasAuthForProvider` to find). This is the ONLY correct removal: NEVER hand-edit `auth-profiles.json` / `models.json` -- that leaves the store row, so the card lingers through cache flushes and even a gateway restart (the store is what this list mirrors). For an OAuth / subscription provider, `disconnect` drops the card but the browser session stays signed in, so the full sign-out is the operator's via the card's remove control.

  Connect and disconnect are exactly what the add / remove screen does by hand. Nobody hand-types model ids or edits stores. Only ever use a key the operator gave you here -- never invent or fetch one.
- **Re-ordering** -- two levels, both drag-driven, both yours to set via a tool:
  - **Provider order** (which brand's flagship is the implicit default): drag a card to a different provider's position, or use the `routing` tool's `set_provider_order`.
  - **Account order** (failover order within one provider that has several accounts): drag its account cards among themselves, or use the `providers` tool's `set_order`. The fallback engine tries the accounts in this order, so it decides which subscription/key carries the load and which is the backup. Work out the order from what the operator describes (e.g. "use the Max account first, the Pro one as backup"), then apply it.

## Signed-out accounts

A subscription account whose sign-in has EXPIRED for good (the refresh token died -- e.g. revoked by a sign-in elsewhere) is marked everywhere it appears: a red "Signed out" tag on its account card beside the Test button, a greyed, crossed-out glyph with a dash on its header usage chip, and a signed-out banner in the chip's dropdown. The Test button stays available and its probe is pinned to that exact account, so it is an honest re-check of that credential -- a healthy sibling account can never green-light it. No refresh, cache flush, or tool can revive a dead refresh token -- the ONLY fix is the operator signing that account in again from this tab (browser OAuth, not yours to do). Until then the engine routes around the account; its usage meters show nothing rather than another account's numbers. Once the account is reconnected, the card clears its old error state by itself -- a lingering probe error means the reconnect has not happened yet, not a stale page.

Connecting an extra account appends it to the provider's account order automatically, so it is immediately visible (own usage chip) and part of the failover. If an account is connected but has NO chip and never takes traffic (possible on stores written by older builds), the account order predates it: fix with the `providers` tool's `set_order`, passing the full account list.

## Where the credentials actually live

One store, not the config file. Every credential -- a pasted API key and a browser sign-in alike -- lives in the per-agent **auth-profiles** store (`auth-profiles.json`), never in `openclaw.json`. The config's provider entry holds only the CONNECTION (base URL, API type, enabled); the secret sits in auth-profiles and the entry references it. So "where is my key" is always auth-profiles, and a raw key sitting in config is a misconfiguration to flag, not the norm.

Profiles are keyed `provider:label` -- `anthropic:default`, `anthropic:work`, `zai:default`. That one shape covers both "one key site-wide" and "two Claude subscriptions": N named profiles per provider, one picked as the default (the `label` on the `providers` connect tool adds a second account; the same label overwrites). How a profile holds its secret depends on the provider:

- **`api_key`** -- a pasted key, and the only type you can create (via the `providers` tool). The operator's key reaches you as a `vault:` reference so the raw key never lands in the chat transcript; the tool resolves it and stores either the key itself or a `keyRef` pointing at an env var / file.
- **`token`** -- a static bearer token with no refresh, e.g. an Anthropic `setup-token`. May carry an `expires`.
- **`oauth`** -- a full subscription sign-in (ChatGPT / Codex, xAI subs): `{ access, refresh, expires, accountId }`. The gateway refreshes it automatically under a file lock and writes the rotated token back. Access tokens are NEVER sent to the browser; only the parsed account (plan, email) is, which is what `providers_info` surfaces.

Why one store (the "token sink"): an OAuth provider can invalidate the previous refresh token when the same account signs in from a second client, so reading from a single file stops OpenClaw and, say, Claude Code logging each other out. The same reason is why the API-key path also lands here rather than in config.

When a provider is authenticated the gateway resolves in order: **auth-profiles -> env var (`<PROVIDER>_API_KEY`) -> inline config -> synthetic local (Ollama)**. A connected profile therefore wins; env and inline keys are legacy sources being folded into the one store, and are exactly the kind of "configured another way" credential `providers_info` exists to surface.

## Stale models, cooldowns, "Unknown model"

When the model list looks wrong after a sign-in or plan change, that is a cache, not a routing problem: the `heal-models-providers` skill covers it and the `oc_flush_model_caches` tool clears it (the same flush as the Site tab's "Flush Caches" button). The page re-reads provider order and refreshes account detail on its own when those change, so a fix you make shows without a reload.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Provider settings](/settings/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Models default chain -- `/settings/models`
- Advanced routing rules -- `/settings/models/routing`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `models-providers` skill -- the runtime models/providers surface: listing the catalogue, checking which account is live, switching a session's model.
- The `who-am-i` skill -- reading the account, plan, and subscription fields.
- The `heal-models-providers` skill -- catalogue / cache / outage and cooldown recovery.
- The `config-routing` skill -- how provider order produces the default chain, and the `routing` tool for changing model choice directly.

Talk to the operator about "which AI services are connected" and "which account is signed in", not credentials and profiles, unless they go technical first.
