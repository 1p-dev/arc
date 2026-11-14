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

The page is **Decision Models**; its route is `/admin/decision-models`, and the Admin menu lists it under Models. It picks the model the `decide` tool answers with: typed questions about a piece of text (which option fits, where it sits on a scale, whether a statement is true), answered with probabilities in well under a second. Talk to the operator about "the model your decide calls use", not config keys.

It draws the decision models as **two lists**, the way Agent Models does. The **Routable** list on top is the order the judge picks in: the first model that can serve answers, and the next one when it cannot or fails. The **Not routable** list below holds models the judge never picks by itself and still uses when a call names them. A row is a model on a provider, with the kind of account it runs on (API, Subscription or Included). The operator drags a row, uses its arrows, or moves it between the lists; **Reset to the default order** appears once they have placed anything. A row whose provider is not connected, switched off, or has no account that can serve stays in its list greyed out, saying why, with a link to Providers; an ignored model is marked **Ignored** and is passed over whichever list it is in. There is no Automatic card: the order of the list is the automatic choice. When no decision model provider is connected the page says it needs one connected under Admin > Providers.

## The order that decides a model

For each `decide` call: the call's own `model` first, which has no fallback and works from the Not routable list too; otherwise the Routable list, first to last, passing over a row that cannot serve, an ignored model and a switched-off provider. With nothing placed the list is the default order: the operator's provider order within each tier, TypeSafe's Jev leading, then a decisions endpoint the customer connected, OpenAI's GPT-6 Luna, Vercel AI Gateway, OpenRouter and Google's Gemini Decision 1 behind. A call that names no model and fails on one moves on to the next row. A model the old setting named was carried into the list as its first row when this build first started, and the update notice says so. While a decision model serves, the same model also ranks agents' search results, unless the operator has a Search ranking rule on Agent Models; with none connected, ranking takes the fast pick.

## Acting on this page

- **Choosing the model**: the operator picks on this page, or you set it with the `models` tool's `set` (setting `judgement`, a `provider/model` from its `list` with kind `judgement`), which puts that model first in the Routable list. `list` shows the two lists as `routable` and `notRoutable`. As the main agent it applies at once; any other agent's set asks the operator on an approval card in its chat. A model in the Not routable list is refused: only the operator moves it up, on the page. Reordering and resetting are the page's alone. An automation that acts on a tuned threshold should name its model in the call rather than rely on this page, because a threshold tuned on one model means nothing on another.
- **Testing a model**: every model card has a **Test** button under it. It sends that one model a fixed yes-or-no question ("Paris is the capital of France") through the judge's own path, once, with no retry and no fallback to another model, and the card shows the answer on one line. A passing test shows the model that served it, the time in milliseconds and what it said ("Said yes (98%)"). A failing one shows why, in the provider's own words with any key removed: the key was refused (the connected key is wrong or revoked), the account can't use the model (a spent quota, a billing limit or no access to that model), not answering right now (busy or unreachable, worth trying again), the answer could not be read, or the request was refused. A test costs a fraction of a cent, writes nothing and does not pick the model. The button is greyed out, with the reason, for a provider that is not connected, switched off or cooling down. The runtime method is `judge.probe` (write scope); you cannot press the button for the operator, but you can run the same check by calling `decide` with that model named.
- **Asking a decision model** is the `decide` tool, not this page; the `judge-router` skill has a worked call.
- **Connecting a decision model provider** (TypeSafe, open to anyone) is on Providers; the `judge-typesafe` skill has the steps, and `decision-provider-setup` walks a customer through signing up. An OpenAI API key needs nothing more than the OpenAI provider; `judge-openai` covers choosing it.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Providers](/admin/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Connect a decision model provider -- `/admin/providers`
- Agent Models -- `/admin/models`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Coverage

Partial: you call decision models with the `decide` tool and can explain them; the installation's decision model is the operator's pick on this page, or yours through the `models` tool with their approval unless you are the main agent.
