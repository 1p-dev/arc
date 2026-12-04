---
name: ui-decision-models
description: "The Admin Decision Models page (/admin/decision-models): the model the decide tool asks typed questions with, answered with probabilities, when a call names none. Load when the operator asks which decision model their agents or automations use, or wants to change it."
tags: [decision-models, decision-model, judgement, judge, judgement-models, judgement-model, ljm, large-judgement-models, typesafe, classification, probabilities, automatic, not-connected, models, per-provider, page]
parent: ui-admin
metadata:
  player-one:
    emoji: "⚖️"
disable-model-invocation: true
---

# Admin → Routing & Models → Other Uses: Decisions

Decisions lives under **Admin → Routing & Models → Other Uses → Decisions** (`/admin/routing/other/decisions`; `/admin/decision-models` and `/admin/judgement-models` redirect here). It orders the models the `decide` tool answers with: typed questions about a piece of text (which option fits, where it sits on a scale, whether a statement is true), answered with probabilities in well under a second. Talk to the operator about "the model your decide calls use", not config keys.

It uses the shared three-tier model list (**Right now**, **Used automatically**, **Only when you pick it**, collapsed **Switched off (N)**, drag/switch controls, **Allow** for **Needs your OK**, **Reset the order**, and **Add a decision provider**): the `ui-models` skill owns those list mechanics. When nothing can answer, **Right now** says so.

## The order that decides a model

One line above the list says what comes before it: "A call that names its own model uses that model, and a rule in Advanced Routing for a helper job runs that job on the rule's model." A helper job (search ranking, browser locate and the like) takes a rule on Chat & Rules' Advanced Routing for its scope first, then this list's first model, which it pins so it does not move on to the second row when the first fails.

For each `decide` call: the call's own `model` first (no fallback, works from below the line too); otherwise **Used automatically** first to last, skipping unavailable, ignored or switched-off rows. With nothing placed, the default tier order follows the active pool's order within each tier: TypeSafe's Jev leading, then a connected decisions endpoint, OpenAI's GPT-6 Luna, Vercel AI Gateway, OpenRouter and Google's Gemini Decision 1 behind. While a decision model serves, it also ranks agents' search results unless a Search ranking rule overrides it; with none connected, ranking takes the fast pick.

## Acting on this page

- **Choosing the model**: the operator picks on this page, or you set it with the `models` tool's `set` (setting `judgement`, a `provider/model` from its `list` with kind `judgement`), which puts that model first among those used automatically. `list` shows the two lists as `routable` and `notRoutable`. As the main agent it applies at once; any other agent's set asks the operator on an approval card in its chat. A model below the line is refused: only the operator moves it up, on the page. Reordering and resetting are the page's alone. An automation that acts on a tuned threshold should name its model in the call rather than rely on this page, because a threshold tuned on one model means nothing on another.
- **Testing a model**: every model row that can serve has a quiet **Test** in its own controls, at its right. It sends that one model a fixed yes-or-no question ("Paris is the capital of France") through the judge's own path, once, with no retry and no fallback to another model, and the row shows the answer on its status line, under the model's name. A passing test shows the model that served it, the time in milliseconds and what it said ("Said yes (98%)"). A failing one shows why, in the provider's own words with any key removed: the key was refused (the connected key is wrong or revoked), the account can't use the model (a spent quota, a billing limit or no access to that model), not answering right now (busy or unreachable, worth trying again), the answer could not be read, or the request was refused. A test costs a fraction of a cent, writes nothing and does not pick the model. A row whose account is switched off, signed out or cooling down has no Test: its status line already says why (an ignored model keeps its Test). You cannot press the button for the operator, but you can run the same check by calling `decide` with that model named.
- **Asking a decision model** is the `decide` tool, not this page; the `judge-router` skill has a worked call.
- **Connecting a decision model provider** (TypeSafe, open to anyone) is on the Accounts & Pools page; the `judge-typesafe` skill has the steps, and `decision-provider-setup` walks a customer through signing up. An OpenAI API key needs nothing more than the OpenAI provider; `judge-openai` covers choosing it.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Accounts & Pools](/admin/accounts)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Connect a decision model provider -- `/admin/accounts`
- Routing & Models -- `/admin/routing`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Coverage

Partial: you call decision models with the `decide` tool and can explain them; the installation's decision model is the operator's pick on this page, or yours through the `models` tool with their approval unless you are the main agent.
