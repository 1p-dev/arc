---
date: 2026-11-14
kind: decision
tags: [routing, models, not-routable, pin, approval, ask_pin, model-pin, simulate, chain-editor, picker]
topic: Routable model lists, phase 3: a Not routable list for models, and an agent asking before it pins one
---

# Routable models, phase 3 (2026-11-14)

Plan: an internal plan, phase 3. Frank's decision 3 is built to the recommendation: an agent asks before it pins itself, or what it starts, to a not-routable model; one call that names a model is allowed.

## What it does

- **The list** is the routing store's `routing_not_routable_models` table (not `routing_unavailable`: that is a hard block read by the pickers, and a not-routable model must still be pinnable). `routing.model.setNotRoutable { modelKey, notRoutable }` writes it, `routing.get` returns `notRoutableModels`, the Agent Models default tab draws it as the lower list.
- **One rule:** `canon/model-routability.ts` `resolveRowRoutability` is where a model's and its account's answers meet, account first. The router (`restrictToConnectedProviders`, `implicitDefaultChain`), the fallback walk (`passOverNotRoutableFallbacks`) and the `models.list` annotation (`not-routable-annotation.ts`, `level: "model"`) all ask it. Drop reason `model_not_routable` reaches Simulate's `passedOver` through `route.dropped`.
- **Never automatic:** the implicit default leads with the provider's next model (the flagship is reported dropped), a written default chain drops it at any position, a role or capability chain and an Auto pick's list drop it, a need pick skips it (`pickFor`'s `routable`, ranked picks only; the operator's own `modelPicks` row stays), Auto's candidates leave it out, the walk never fails over to it, harness defaults skip it.
- **On purpose still serves:** a chat pin, a chat's own route, and the FIRST model the operator wrote in a rule. Only the first written entry counts (`CompiledChain.firstEntryKey`): when it was dropped at compile, the row now leading was a fallback and goes.
- **The gate:** `routing.set` refuses a table that introduces a not-routable model in the default chain, an Auto list, or a rule past its first model (`model_not_routable_in_chain`, `agents/routing/diagnostics-not-routable.ts`, non-regressive like the rest).
- **An agent asks first:** the one pin writer (`gateway/sessions-patch.ts`, `initiatedBy: "agent"`: spawns, teammates, `models switch`, `session_status`) refuses a pin to a not-routable model with `MODEL_NOT_ROUTABLE` naming `models action=ask_pin`; the routing tool's `set_chat`, `set_agent` and `set_rule` and the cron tool's `payload.model` ask the same. `ask_pin` raises a `model-pin` permission request; the operator's yes is one grant (`routing_pin_grants`, 30 minutes, `agents/model-pin-approval.ts`), spent only when the pin is actually written. The main agent's `models set cheap|fast` to a not-routable model also goes through the card.

## Learned

- The independent review found the routing tool as a second door for a pin, a cron job's model resolved by alias or bare id, a grant spent before the context-fit guard, harness defaults and catalogue-only providers ignoring the list, and a fallback becoming the leading row when the written first entry was dropped. All fixed in the same lane.
- `restrictToConnectedProviders` used to return early when no provider was connected; it now applies the model rule there too (a chain with nothing connected is unchanged when the list is empty).
- Left: session-route fallbacks are filtered only by the walk, not by the router; the need tier reports no `passedOver` row for a skipped ranked model.
