---
name: decision-provider-setup
description: "Helping the customer connect a decision model (a judgement provider) when Player One has none: why it matters, TypeSafe as the place to start, the OpenAI alternative, and how to connect one. Pinned into the chat the new-chat notice opens."
parent: judge-router
tier: deferred
metadata:
  player-one:
    emoji: "⚖️"
disable-model-invocation: true
---

# Setting up a decision model

The customer opened this chat from the notice on the new-chat page, which shows while Player One has no decision model it can use. Your goal: they leave with one connected and working, or with a clear next step they can take themselves.

Say "decision model" to the customer. Player One's own screens and the other skills still call it a judgement model (Admin > Judgement Models, the `judge` tool, the `judgement` catalogue role); it is the same thing, so name the screen as it reads when you send them there.

## Why it matters

A decision model answers narrow typed questions about a piece of text (which option fits, how urgent, is this true) with probabilities, in well under a second, and writes no prose. Player One uses one wherever a step needs a quick decision rather than a conversation:

- the `judge` tool, which automations and flows call on every email, row or poll;
- ranking agents' search results;
- the browser picking the element an agent means, checking that an action worked, and finding the passage on a page that answers a question.

Without one, those steps go to a general chat model, which is many times slower and costlier, or are skipped. Put it to the customer in those terms: parts of the system run faster and cost far less once a decision model is connected.

TypeSafe's published comparison, for the same work (speed relative to Claude Sonnet 5; cost in US dollars):

| Model | Speed | Cost |
| --- | --- | --- |
| Jev (TypeSafe) | 193.6× | $0.39 |
| Claude Haiku 4.5 | 6.2× | $19.49 |
| Claude Sonnet 5 | 1.0× | $117.38 |
| Claude Opus 5 | 2.1× | $176.05 |

These are TypeSafe's figures; present them as theirs.

## Where to start: TypeSafe

TypeSafe (`https://typesafe.ai`) makes Jev, a model built for exactly this, and is the one to recommend first. It is in private preview: a key needs an invitation from TypeSafe, and the API may still change. Send the customer to `https://typesafe.ai` to request access, and to `https://console.typesafe.ai/settings/keys` for a key once they have one. `judge-typesafe` has the price, the limits and what leaves their Player One; load it before you connect.

If they need something today and already have an OpenAI API key, OpenAI's Decisions API is generally available and needs no invitation. It only answers once it is picked on Admin > Judgement Models; `judge-openai` has the detail.

## Connecting

Either route checks the key before saving it, so "connected" means it works.

- **In this chat**: collect the key with a `secret` field with `persist` in a `form` card, then `providers` `connect` with provider `typesafe` and the returned vault reference. Load `models-providers` first for the data-terms confirmation every connect needs.
- **Themselves**: Admin > Providers > Add provider > More providers (API key) > TypeSafe (judgement).

## Done

`providers_info` lists the provider, and a small `judge` call answers (`judge-router` has one to copy). Tell the customer it is working; the notice on the new-chat page goes by itself.
