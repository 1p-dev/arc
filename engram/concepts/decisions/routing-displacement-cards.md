---
created: 2026-08-21
updated: 2026-08-21
---
# Displacement cards: rulings 24 and 25, and the explainer

What a chat user is told when the system routes around the model they are on. Shipped in v0.3.165. Owner: `runtime/src/canon/displacement.ts`, which composes both the sentence and the explainer; the chat card, the agent's models tool and the CLI render them verbatim.

The card family is called **Player One Routing**. Its title is a constant (`ROUTING_CARD_TITLE`) so no provider string can ever occupy the heading slot.

## Ruling 24: a notice about routing around your intent persists

When the system routes around a model the operator chose (a pinned model whose provider is switched off, or that they have since ignored) or around a switched-off chain primary, **the card renders on every turn until the operator changes the model themselves.**

Operator, 2026-08-20, verbatim: "this keeps the user informed, and allows them to make the decision - hiding it will just cause massive confusion, better they correct manually".

The pinned choice survives the outage organically: nothing clears it and nothing restores it. When the provider returns, the same pin serves because it was there all along.

## Ruling 25: your own ignore is not news on a default selection

Operator, 2026-08-20, verbatim: "no, we dont need to see ignored models in general (hence ignored)" then "yes, unless you pinned it". Generalised the same evening, verbatim: "yes, i agree: 'silence operator-caused displacement on default chats (provider-off joins ignore), keep the cards for pinned chats and real faults, and give those the explainer.'"

- A chain resolving past an operator-ignored model, or past a model whose provider the operator switched off, **on a default (inherited) selection is silent**, on any turn. The operator's own setting is not news, and the picker already shows what serves.
- The card shows **only** when the chat is pinned to (or the user explicitly picked) that model and is not getting it, on every turn until they change it.
- An ignored model never serves, pinned or not ("hence ignored"). The pin is routed around and kept, exactly like a pin on a switched-off provider, and pinning an ignored model is refused at write time in the same calm voice.
- Unchanged by ruling 25: fault and recovery cards, context-too-small, provider-level cards, and the capitalised family for every sentence that still renders.

**The second line is one complete sentence owned by `displacement.ts`**: "You've ignored <model>" or "You've switched off the provider of <model>". No surface composes it from a cause code. Printing "you've ignored X" for a switched-off provider was exactly that defect: two prose emitters (the gateway continuation text and the UI card) both keyed on `cause` alone and ignored `reason`, so they were still saying "ignored" after `provider_disabled` joined the same cause.

## Ruling 26: a fallback is not a pick

Operator, 2026-08-20 evening, on the promotion rule, verbatim: "ok do the change". Semantics stay "follow unless picked".

When a turn falls over to a fallback model, the session's stored selection is promoted **only** when the selected model's own failure was durable: `billing`, `auth`, `auth_permanent`, `model_not_found`. A dead primary then stops being re-tried on every send and the picker shows what now serves.

A transient fault (`overloaded`, `rate_limit`, `timeout`, unknown) **never promotes**. That would be a pin the user did not make, and the chat would never return to its primary on its own. Observed live on 2026-08-20: the main chat fell to kimi-k3 during an overload drill and stayed there. After a transient fallback the selection is untouched and the next turn re-resolves from the chain primary. The fallback card, in recovery framing, is the whole record of the event.

## The explainer

Every card that remains carries the turn's real decision walk, not a summary of it:

- `data.trace`: ordered rows of `{ref, outcome, reason, until?}` where outcome is skipped, failed or served, reason is in the canon vocabulary, and `until` appears when the state is clocked. Compile-time skipped rows are included.
- `data.why`: one composed sentence saying what happened, why (your setting, or the fault with its reason), and what you can do: re-enable, unignore, reconnect, wait, fix the route, pick another model.
- `data.detail`: the complete second-line sentence above.
- The raw provider string stays available behind a disclosure. It is never hidden.
- A refused switch carries `why` alone, because no walk happened.
- The terminal card's remedy is "add a fallback under Routes".

## The lesson behind the disclosure

An earlier fix moved an ugly fault string behind a disclosure and rendered an empty reason on the card face. The complaint stopped, tests passed, and it shipped. Hours later the same operator, on a real failure: "1 it shuold say want went wrong, and the model fallback chain". The card had gone quiet.

**When a surface shows an ugly string there are two possible faults, in different places.** Either the string is in the wrong slot, fixed at the surface by giving the slot a constant; or the string is not fit to read, fixed at emission by the layer that knows what happened composing the sentence. Hiding it at the surface is neither, and pays for the cosmetic win with information the reader needed. The question that catches it: if this string were perfectly worded, would I still want it where it is?

## Gotchas

- Ruling 15 stands: drills are transcript-invisible, and the injector's wording is neutral.
- One state can reach a page by more than one route. An overloaded account arrives at the providers page both as a cooldown row and as a `providers.health` issue, rendered by different elements. Restyling one leaves the other.
- Gateway-authored strings do not appear in UI source, so grepping the UI for copy you can see on screen finds nothing and reads as proof of absence. Grep for the symbol, and follow the data path backwards from the render site.

## Related

- [The availability precedence ladder](availability-precedence-ladder.md)
- [Follow unless picked](model-selection-follow-unless-picked.md)
- [The capitalised message family](capitalised-message-family.md)
