---
name: judge-typesafe
description: "TypeSafe as a decision model provider: access, connecting a key from chat or from Admin, what leaves the customer's Arc, price, limits, and pinning a Jev version."
parent: judge-router
tier: deferred
metadata:
  player-one:
    emoji: "⚖️"
disable-model-invocation: true
---

# TypeSafe

TypeSafe makes Jev, a decision model: it answers typed questions with probabilities and generates no text. In Arc it is a provider with no chat models. It never appears in the chat model picker, it cannot be routed to, and its one job is to answer `decide`.

## Access

Anyone can create a TypeSafe account, with Google or an email code, at `https://console.typesafe.ai` (sign-up checked open on 2026-11-08). The API may still change, so treat anything built on it as beta. `decision-provider-setup` has the step-by-step walkthrough for a customer signing up.

## Connecting

Either route ends in the same place, and both refuse a bad key on the spot: Arc checks the key with TypeSafe before it saves it, so "connected" means the key works.

- **The customer does it**: Admin > Accounts & Pools > Add account (with more than one pool, then Connect a new account…) > TypeSafe. Keys are created at `https://console.typesafe.ai/keys`.
- **You do it in chat**: collect the key with a `secret` field with `persist` in a `form` card, then `providers` `connect` with provider `typesafe` and the returned vault reference. Load `models-providers` first: it carries the data-terms confirmation every provider connect needs, and the rule that only a clear yes counts.

Once connected, `providers_info` lists `typesafe` and `decide` answers. There is nothing else to configure.

## What leaves the customer's Arc

Every `decide` call sends its `state` and its questions to TypeSafe, under the customer's own account and TypeSafe's own terms, not Player One's. For inbox triage that is the content of their mail. Say this plainly when you propose a recipe, and send only the fields the questions need. The customer checks TypeSafe's terms for retention and training; do not state them as fact.

The browser sends it pages too, with no `decide` call in sight. When an agent's `oc_browser` act names its element with `find` or `steps`, the page's interactive elements (their names and the text around them) go to the connected decision model to pick the one meant. When an act carries `expect`, or a snapshot carries `read`, the page's text goes to it to check the result or find the passage that answers the question. That includes pages the agent is signed in to, which the data-terms confirmation covers. A sandboxed agent's pages never go to a decision model.

## Price and limits

- $0.042 per million input tokens, output free. A triage call of about 800 tokens costs three thousandths of a cent.
- 64k tokens across state and all questions; 32k for state plus the longest question. An oversized call is refused, not truncated.
- Text only. Transcribe or extract images, audio and PDFs first.
- About 1,200 requests a minute per account. Several calls side by side are fine; thousands at once are not.

## Pinning

With no model given, `decide` uses the installation's decision model, chosen on Admin > Routing & Models > Other Uses > Decisions (`/admin/routing/other/decisions`), when its provider is connected and switched on; otherwise the curated model, `jev-1.13.0`. A call's own `model` wins over both. `jev-latest` and `jev-preview` are aliases that move when TypeSafe ships. Thresholds are tuned against one version, so an automation that acts on a threshold names a version: left unset, the model follows the operator's choice and the catalogue. Never pin an alias.
