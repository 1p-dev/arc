---
name: judge-openai
description: "OpenAI's Decisions API as a judgement model: how it is chosen (never automatic), what it needs, what leaves the customer's Player One, price, and limits."
parent: judge-router
tier: deferred
metadata:
  player-one:
    emoji: "⚖️"
disable-model-invocation: true
---

# OpenAI Decisions API

OpenAI's Decisions API answers the same typed questions as TypeSafe's Jev, with GPT-6 Luna. It is generally available, so there is no invitation and no preview. In Player One it is a judgement choice on the OpenAI provider, not a provider of its own: an OpenAI API key is all it needs.

## Chosen, never automatic

Connecting an OpenAI key does not make `judge` work. The customer picks it on Admin > Judgement Models (OpenAI, GPT-6 Luna), or a call names `openai/gpt-6-luna` in its `model`. It is never the judge by default, and Automatic never takes it. That is deliberate: the judgement model also ranks agents' search results, so connecting a key must not change how search ranks. Once the customer picks it there, search ranking uses it too, unless they have a Search ranking rule on Agent Models. It has not been measured on a search-ranking call, which asks up to 80 questions in one request; if searches slow down or lose their ranking after choosing it, choose Automatic again.

Player One calls it with the OpenAI API key only. A ChatGPT (Codex) sign-in is not used for it.

## What leaves the customer's Player One

Every `judge` call sends its `state` and its questions to OpenAI, under the customer's own OpenAI API account and OpenAI's own terms, not Player One's. Choosing it for search ranking also sends the candidate snippets (memory, files, skills) to OpenAI on every ranked search. Say this plainly when you propose a recipe, and send only the fields the questions need.

## Price and limits

- $0.10 per million input tokens, with output not charged. Input that repeats between calls is cheaper, and OpenAI's long-context and regional multipliers apply.
- GPT-6 Luna is the only model the Decisions API takes.
- Player One allows up to 100 questions a call. Choices need distinct option ids, and a score takes 2 to 10 levels.
- Text goes as the input. An object or an array goes as one JSON part. Images and files are not passed by `judge`.
- A question OpenAI declines comes back as a refusal naming the question; the call fails rather than returning a guess.

## Which backend answered

Each answer carries `provider` and `model`. A threshold tuned on Jev means nothing on GPT-6 Luna, so an automation that acts on a threshold names its model in the call and keeps the pair with any verdict it acts on.
