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

# Admin → Decision Models

The page is **Decision Models**; its route is `/admin/decision-models`, and the Admin menu lists it under AI Providers. It picks the model the `decide` tool answers with: typed questions about a piece of text (which option fits, where it sits on a scale, whether a statement is true), answered with probabilities in well under a second. Talk to the operator about "the model your decide calls use", not config keys.

It draws the decision models on the same list as Agent Models. **Right now** at the top names the model that would answer now and the one that takes over when it cannot. **Used automatically** is the order the judge picks in: the first model that can serve answers, and the next one when it cannot or fails. **Only when you pick it**, below the line, holds models the judge never picks by itself and still uses when a call names them. A row is a model on its account, with the account's kind (API, Subscription or Included) and how it bills (In your plan, Included, Free, Pay per use, or Plan, can cost extra). The operator drags a row by its grip (or moves it with Alt and the arrow keys, or its menu; below the line there is no order, since nothing there is used by itself, so a row there has no Move earlier or later and only crosses the line), or moves it across the line from the row's options, the sliders button at its right as on Accounts (**Use automatically** below the line or **Stop using automatically** above it, and beside it **Turn off for decisions**); a drag changes only the order, and a move across the line is that one model's switch. A model that can add to a bill asks once before it is used automatically. **Turn off for decisions** takes a row off both lists for that use alone, with no question: it is then never used for it, by itself, when the operator picks it or when a call or an agent names it (a call that names it is refused, saying how to turn it back on), and its other uses are untouched. A toast says so, with **Undo**. The rows turned off sit in **Turned off (N)**, collapsed at the foot of the page, each with **Turn back on**, which puts it back where it was before it was turned off: the switch it had then, or none, so it follows its account again. Only the operator turns one back on; an agent can turn one off. Its account's Used for switch on Accounts is the other way to keep a whole account's rows below the line. **Reset the order** appears once anything is placed. A provider that was never connected has no row: when any were left out, **Add a decision provider** under the list opens the Add an account dialog on its Decisions group and offers it instead. A row whose account cannot serve (signed out, switched off, cooling down) stays in its list greyed out, saying why, with **Open Accounts**; a row below the line because its account is off for decisions says so, with **Change it on Accounts**; an ignored model says it is ignored and is passed over whichever list it is in. There is no Automatic card: the order is the automatic choice. When nothing can answer, Right now says so.

## The order that decides a model

For each `decide` call: the call's own `model` first, which has no fallback and works from below the line too; otherwise the models used automatically, first to last, passing over a row that cannot serve, an ignored model and a switched-off provider. With nothing placed the list is the default order: the operator's provider order within each tier, TypeSafe's Jev leading, then a decisions endpoint the customer connected, OpenAI's GPT-6 Luna, Vercel AI Gateway, OpenRouter and Google's Gemini Decision 1 behind. A call that names no model and fails on one moves on to the next row. A model the old setting named was carried into the list as its first row when this build first started, and the update notice says so. While a decision model serves, the same model also ranks agents' search results, unless the operator has a Search ranking rule on Agent Models; with none connected, ranking takes the fast pick.

## Acting on this page

- **Choosing the model**: the operator picks on this page, or you set it with the `models` tool's `set` (setting `judgement`, a `provider/model` from its `list` with kind `judgement`), which puts that model first among those used automatically. `list` shows the two lists as `routable` and `notRoutable`. As the main agent it applies at once; any other agent's set asks the operator on an approval card in its chat. A model below the line is refused: only the operator moves it up, on the page. Reordering and resetting are the page's alone. An automation that acts on a tuned threshold should name its model in the call rather than rely on this page, because a threshold tuned on one model means nothing on another.
- **Testing a model**: every model row that can serve has a quiet **Test** in its own controls, at its right. It sends that one model a fixed yes-or-no question ("Paris is the capital of France") through the judge's own path, once, with no retry and no fallback to another model, and the row shows the answer on its status line, under the model's name. A passing test shows the model that served it, the time in milliseconds and what it said ("Said yes (98%)"). A failing one shows why, in the provider's own words with any key removed: the key was refused (the connected key is wrong or revoked), the account can't use the model (a spent quota, a billing limit or no access to that model), not answering right now (busy or unreachable, worth trying again), the answer could not be read, or the request was refused. A test costs a fraction of a cent, writes nothing and does not pick the model. A row whose account is switched off, signed out or cooling down has no Test: its status line already says why (an ignored model keeps its Test). You cannot press the button for the operator, but you can run the same check by calling `decide` with that model named.
- **Asking a decision model** is the `decide` tool, not this page; the `judge-router` skill has a worked call.
- **Connecting a decision model provider** (TypeSafe, open to anyone) is on the Accounts page; the `judge-typesafe` skill has the steps, and `decision-provider-setup` walks a customer through signing up. An OpenAI API key needs nothing more than the OpenAI provider; `judge-openai` covers choosing it.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Accounts](/admin/accounts)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Connect a decision model provider -- `/admin/accounts`
- Agent Models -- `/admin/models`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Coverage

Partial: you call decision models with the `decide` tool and can explain them; the installation's decision model is the operator's pick on this page, or yours through the `models` tool with their approval unless you are the main agent.
