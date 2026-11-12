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

It lists the decision models of the providers the judge can call, a group per provider with the catalogue's **Default** marked and a check on the model in use. A provider the operator has not connected is greyed out with "Not connected" and a link to Providers; when no decision model provider is connected the page says it needs one connected under Admin > Providers. **Automatic** lets the judge take the catalogue's leading decision model on the first decision model provider that is connected. When the saved model was retired and replaced, the page names the newer model it runs on; when the saved model is one the catalogue does not list, the page says so, since the judge still sends it while its provider is connected.

## The order that decides a model

For each `decide` call: the call's own `model` first; then the pick on this page, while its provider is connected and switched on; then Automatic: TypeSafe's Jev, then a decisions endpoint the customer connected, then OpenAI's GPT-6 Luna, then Vercel AI Gateway, then OpenRouter, then Google's Gemini Decision 1, the first that is usable. A pick on a provider that is not connected or is switched off falls to Automatic, as if nothing were chosen, so a disconnected provider never stops a judgement. A call that names no model and fails on one model moves on to the next usable one in that order. While a decision model is in use (the pick here, or Automatic's lead), the same model also ranks agents' search results, unless the operator has a Search ranking rule on Agent Models; with none connected, ranking takes the fast pick.

## Acting on this page

- **Choosing the model**: the operator picks on this page, or you set it with the `models` tool's `set` (setting `judgement`, a `provider/model` from its `list` with kind `judgement`). As the main agent it applies at once; any other agent's set asks the operator on an approval card in its chat. Automatic is the page's alone. An automation that acts on a tuned threshold should name its model in the call rather than rely on this page, because a threshold tuned on one model means nothing on another.
- **Asking a decision model** is the `decide` tool, not this page; the `judge-router` skill has a worked call.
- **Connecting a decision model provider** (TypeSafe, open to anyone) is on Providers; the `judge-typesafe` skill has the steps, and `decision-provider-setup` walks a customer through signing up. An OpenAI API key needs nothing more than the OpenAI provider; `judge-openai` covers choosing it.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Providers](/admin/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Connect a decision model provider -- `/admin/providers`
- Agent Models -- `/admin/models`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Coverage

Partial: you call decision models with the `decide` tool and can explain them; the installation's decision model is the operator's pick on this page, or yours through the `models` tool with their approval unless you are the main agent.
