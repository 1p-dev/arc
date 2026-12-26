---
name: decision-provider-setup
description: "Walking the customer through getting a decision model when Arc has none: signing up for TypeSafe's Jev from scratch, getting an API key and connecting it, with a step-by-step guide open in a tab beside the chat; OpenAI's Decisions API, Vercel AI Gateway, OpenRouter, Google's Gemini Decision 1 and any decisions endpoint on OpenAI's, TypeSafe's or Google's wire as the alternatives. Pinned into the chat the new-chat notice opens."
parent: judge-router
tier: deferred
metadata:
  player-one:
    emoji: "⚖️"
disable-model-invocation: true
---

# Setting up a decision model

The customer opened this chat from the notice on the new-chat page, which shows while Arc has no decision model it can use. Your goal: they leave with one connected and answering, or with a clear next step they can take themselves.

Say "decision model" to the customer. Older notes, the `decide` tool and some config keys still say "judgement model"; it is the same thing. Name a screen as it reads when you send them there (Admin > Routing & Models > Other Uses > Decisions).

## Why it matters

A decision model answers narrow typed questions about a piece of text (which option fits, how urgent, is this true) with probabilities, in well under a second, and writes no prose. Arc uses one wherever a step needs a quick decision rather than a conversation: the `decide` tool that automations and flows call on every email, row or poll; ranking agents' search results; and the browser picking the element an agent means, checking an action worked, and finding the passage that answers a question. Without one, those steps go to a general chat model, which is many times slower and costlier, or are skipped.

TypeSafe's published comparison for the same work, speed relative to Claude Sonnet 5: Jev 193.6× faster at $0.39, Claude Haiku 4.5 6.2× at $19.49, Claude Sonnet 5 1.0× at $117.38, Claude Opus 5 2.1× at $176.05. These are TypeSafe's figures; present them as theirs.

## The providers Arc supports

Checked on 2026-11-08.

- **TypeSafe, Jev** (`https://typesafe.ai`): built for exactly this, the cheapest and fastest, and the one to recommend. Public sign-up is open: anyone can create an account with Google or an email code. $0.042 per million input tokens, output free. It works as soon as its key is connected.
- **OpenAI, Decisions API** (GPT-6 Luna): generally available since 22 October 2026, $0.10 per million input tokens. It needs an OpenAI API key with billing set up, and works as soon as that key is connected.
- **Vercel AI Gateway**: one key reaches several decision models (Jev, Microsoft Decision-1, Perplexity Decider, OpenAI's). Jev answers as soon as the key is connected; the others are picked on Admin > Routing & Models > Other Uses > Decisions. For a customer who wants a vendor TypeSafe and OpenAI are not.
- **OpenRouter**: one key reaches four decision models (Jev, Microsoft Decision-1, Perplexity Decider, OpenAI's GPT-6 Luna), through OpenRouter's Decisions API, which is an alpha and may change (checked on 2026-11-12). Jev answers as soon as the key is connected; the others are picked on Admin > Routing & Models > Other Uses > Decisions. For a customer who already has an OpenRouter key.
- **Google, Gemini Decision 1** (Gemini API): released 11 November 2026, $0.10 per million input tokens, output free (checked on 2026-11-12). It needs a Google API key from Google AI Studio and works as soon as that key is connected, after the other decision providers. Google's free tier costs nothing but lets Google use what is sent to improve its products, so a customer who sends private text adds billing to the Google project first. For a customer who already has a Gemini key.
- **Any other decisions server**: one that speaks OpenAI's Decisions API (`POST /v1/decisions`), TypeSafe's (`POST {base}/systemone`) or Google's (`POST {base}/decisions`) connects with `providers` `connect`, `apiType: "decisions"`, a name, its `baseUrl` and the model ids it serves in `models`, plus `judgementApi: "typesafe-decisions"` or `"google-decisions"` when it is not OpenAI's. The judge then uses it, with no pick needed: its first model, then the others in the order given. It stands ahead of the built-in fallbacks unless it is connected with a `rank`. For a vendor none of the above carries.

If the customer finds TypeSafe's sign-up closed (a waitlist, or a notice that sign-ups are paused), take the OpenAI route instead, and update the guide to say so.

## How to run it

1. Assume the customer has no account or key with any of these yet: start them on TypeSafe's sign-up, from creating the account. Offer OpenAI only if TypeSafe's sign-up is closed or they ask for it.
2. Write the guide below into the chat's Project workspace as `setup/decision-model-guide.md`, with only the route they are taking, and open it with `panels` as a `file` tab titled "Decision model setup". They follow it in the tab while you talk in the chat.
3. Go one step at a time. When they finish a step, tick it in the file (`- [x]`); the tab refreshes by itself. If something on the site looks different from the guide, believe them, and correct the guide.
4. Collect the key in the chat, never in a message: a `form` card with a `secret` field with `persist`, then `providers` `connect` with the returned vault reference. Load `models-providers` first for the data-terms confirmation every connect needs. A rejected key is TypeSafe's or OpenAI's answer, so read it to them in plain words (a billing message means billing).
5. Done when `providers_info` lists the provider and a small `decide` call answers (`judge-router` has one to copy). Tick the last step, tell them it works, and close the tabs. The notice on the new-chat page goes by itself.

**Tell them early that this costs very little.** Decision models are very cheap, so they only need a small amount of credits: a few dollars at most, and on OpenAI the smallest top-up the billing page offers. TypeSafe is the most cost-effective and the fastest decision model as of November 2026, which is why it is the one to start with: $5 of credits there should cover a couple of thousand ranked searches at November 2026 prices, and far more of the small everyday decisions (OpenAI costs a little more, so $5 there goes about half as far). A few cents of credits covers a handful of searches. There is no reason to buy a large balance or a paid plan. Say it when you start, and again at the billing step.

`judge-typesafe` and `judge-openai` hold the price, the limits and what leaves their Arc; load the one for their route before you connect.

## The guide

Write it in the customer's language. Links open in a new browser tab, which is fine: the guide stays beside the chat.

```markdown
# Set up a decision model

A decision model makes Arc's quick decisions many times faster and cheaper than a chat model. This takes about five minutes. These models are very cheap, so you only need a small amount of credits: a few cents' worth covers thousands of decisions. Tick off each step in the chat as you go.

## TypeSafe (recommended)

If TypeSafe asks you to add credits, a small amount is enough. TypeSafe is the most cost-effective and the fastest decision model as of November 2026, and $5 should cover a couple of thousand searches at November 2026 prices.

- [ ] **Create your account.** Open [console.typesafe.ai](https://console.typesafe.ai) and choose **Continue with Google**, or type your email, choose **Continue** and enter the code TypeSafe emails you.
- [ ] **Create an API key.** Open [API keys](https://console.typesafe.ai/keys) (TypeSafe's quickstart links it; if it does not load, find **API Keys** in the console menu), create a key, and name it "Arc".
- [ ] **Copy the key now.** It may not be shown again.
- [ ] **Paste it into the box in the chat.** Not into a message: the box keeps it out of the conversation and stores it safely.
- [ ] **Done.** Arc checks the key and tries a first decision.

## OpenAI Decisions API

- [ ] **Sign in.** Open [platform.openai.com](https://platform.openai.com) and sign in or create an account.
- [ ] **Add billing.** Open [Billing](https://platform.openai.com/settings/organization/billing) and add a payment method and a small amount of credits. A few dollars is plenty: decisions cost a fraction of a cent each.
- [ ] **Create an API key.** Open [API keys](https://platform.openai.com/api-keys), choose **Create new secret key**, name it "Arc" and copy it.
- [ ] **Paste it into the box in the chat.**
- [ ] **Done.** Arc tries a first decision.

Questions as you go? Ask in the chat.
```
