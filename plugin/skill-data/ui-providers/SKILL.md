---
name: ui-providers
description: "The Settings → Providers tab: the connected AI services (sign-in status, which account/plan each is on, provider order that picks the default model), and what you can and cannot do for the operator from the panel. Load who-am-i for reading accounts, heal-models-providers for stale models/caches, config-routing for how provider order sets the default."
parent: ui-settings
metadata:
  openclaw:
    emoji: "\U0001F50C"
disable-model-invocation: true
---

# Settings → Providers

Where the operator connects the AI services their agents run on. One card per
connected provider: how it is signed in (a subscription account or an API key),
its default model, the signed-in account and plan, and per-card test / refresh /
remove controls. The cards are drag-ordered, and that order matters: the first
provider's flagship is the model everything falls back to when no rule or
default chain applies (see `config-routing` for the precedence).

## Acting on this tab

Load `tools_load({ toolsets: ["models-providers"] })` (gives `providers_info`,
`whoami`, `models`, `routing`). If it answers `unavailable_for_agent`, this
agent's role excludes the provider surface -- say so, do not improvise.

- `providers_info` -- every connected provider, its credential status, and the
  full signed-in account / subscription / plan detail. This is your read; the
  operator already sees the cards, so lead with what the cards do **not** show
  (plan tier, an expiring sign-in, a provider configured by env var only).
- `whoami` -- which provider and account the current run is actually on.

## What is the operator's to do, not yours (partial coverage)

Sign-in and ordering happen in the browser, and you cannot do them for the
operator:

- **Connecting / signing in** -- OAuth and API-key entry run through an
  interactive screen. Walk the operator through which service to pick and what
  it needs, but the sign-in click is theirs. There is no agent tool that signs a
  provider in.
- **Re-ordering** -- the priority order is set by dragging the cards. You can
  explain the effect (it chooses the implicit default model) and recommend an
  order, but tell the operator to drag, or change the actual default with the
  `routing` tool instead (`config-routing`).

## Stale models, cooldowns, "Unknown model"

When the model list looks wrong after a sign-in or plan change, that is a cache,
not a routing problem: load `heal-models-providers` and flush with
`oc_flush_model_caches` (the same flush as the Site tab's "Flush Caches"). The
page re-reads provider priority on the `routing.event` gateway event and
refreshes account / usage data after sign-in changes, so a fix you make shows up
without a reload.

## Deep material

- `who-am-i` -- reading the account, plan, and subscription fields.
- `heal-models-providers` -- catalogue / cache / outage and cooldown recovery.
- `config-routing` -- how provider order produces the default chain, and the
  `routing` tool for changing model choice directly.

Talk to the operator about "which AI services are connected" and "which account
is signed in", not credentials and profiles, unless they go technical first.
