---
name: judge-openai
description: "OpenAI's Decisions API as a decision model: when it judges (a fallback after TypeSafe), what it needs, what leaves the customer's Arc, price, and limits."
parent: judge-router
tier: deferred
metadata:
  player-one:
    emoji: "⚖️"
disable-model-invocation: true
---

# OpenAI Decisions API

OpenAI's Decisions API answers the same typed questions as TypeSafe's Jev, with GPT-6 Luna. It is generally available, so there is no invitation and no preview. In Arc it is a decision model choice on the OpenAI provider, not a provider of its own: an OpenAI API key is all it needs.

## A fallback after TypeSafe

The judge uses a decision model whenever it has one: TypeSafe's Jev first, then a decisions endpoint the customer connected, then GPT-6 Luna on an OpenAI API key, then Vercel AI Gateway, then OpenRouter, then Google's Gemini Decision 1. So an OpenAI key alone makes `decide` work, and an unpinned call that fails on TypeSafe falls back to it. The customer can also pick it on Admin > Routing & Models > Other Uses > Decisions (OpenAI, GPT-6 Luna), and a call can name `openai/gpt-6-luna` in its `model`.

The decision model also ranks agents' search results, unless there is a Search ranking rule under Advanced Routing on Chat & Rules, so an OpenAI key alone ranks search through the Decisions API. It has not been measured on a search-ranking call, which asks up to 80 questions in one request; if searches slow down or lose their ranking, a TypeSafe key, or a Search ranking rule, takes it off that job.

Arc calls it with the OpenAI API key only. A ChatGPT (Codex) sign-in is not used for it.

## What leaves the customer's Arc

Every `decide` call sends its `state` and its questions to OpenAI, under the customer's own OpenAI API account and OpenAI's own terms, not Player One's. Choosing it for search ranking also sends the candidate snippets (memory, files, skills) to OpenAI on every ranked search. Say this plainly when you propose a recipe, and send only the fields the questions need.

## Price and limits

- $0.10 per million input tokens, with output not charged. Input that repeats between calls is cheaper, and OpenAI's long-context and regional multipliers apply.
- GPT-6 Luna is the only model the Decisions API takes.
- Arc allows up to 100 questions a call. Choices need distinct option ids, and a score takes 2 to 10 levels.
- Text goes as the input. An object or an array goes as one JSON part. Images and files are not passed by `decide`.
- A question OpenAI declines comes back as a refusal naming the question; the call fails rather than returning a guess.

## Which backend answered

Each answer carries `provider` and `model`. A threshold tuned on Jev means nothing on GPT-6 Luna, so an automation that acts on a threshold names its model in the call and keeps the pair with any verdict it acts on.
