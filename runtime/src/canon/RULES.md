# The availability family — canonical rules

The behavioural ruleset for "can this serve, and if not, why" across models, accounts and providers. The code owning these rules lives beside this file (see [README.md](README.md) for the module inventory); this document is the prose contract every surface and session follows, orchestrated or not.

## The three operator levels

"Do not use this" exists at three levels, each an explicit operator act, each stored where its domain lives, none confusable with the others:

| Level | Control | Meaning |
| --- | --- | --- |
| Account | Turn off on the account row: for a duration ("inactive for 2 hours") or permanently | Permanent means UNTIL RE-ENABLED — never a sentinel date. Durable across restarts. |
| Model | The ignore control on a model | The model stays visible everywhere and is never auto-selected or served. |
| Provider | The provider's enabled switch | Operator intent with intended provider-wide effect across every way the provider is connected. |

Automatic states — failure cooldowns, billing/auth lockouts, refresh backoffs, usage-meter windows — are a different kind of fact and are never presented as, stored with, or cleared like operator intent. Fault-injection drills are a third kind: ephemeral by design, never durable, never able to masquerade as either.

## The precedence ladder

When several states hold at once, the REPORTED verdict is the highest of:

1. **Operator disable** — durable intent outranks everything, including drills: a drill must never make an operator's off read as something else.
2. **Agent disable** — a distinct arm with its own store key and a required record of WHICH agent set it. An agent can never re-enable what the operator turned off — that is structural (separate keys), not policy.
3. **An injected fault (drill)** — outranks derived state only. A drill fired at an account something durable already disables reports MASKED, naming the masking level, so no test passes vacuously.
4. **Deliberate usage cooldown** (meter at 100%, genuine burst) — applies even to providers that bypass transient cooldowns.
5. **Automatic failure disable** (billing / permanent-auth ladder).
6. **Transient failure cooldown.**
7. **OAuth refresh backoff** (transient only; a terminal refresh failure projects sign-in-required through its own path).

Every verdict is recomputed from durable state at read time. Nothing caches a verdict to restore later; expiry of any timed state is derivation, never a sweep — so a drill ending, a window lapsing or a snapshot refreshing can never fake a re-enable or resurrect a cleared state.

## Disabled is still maintained

An operator disable stops SERVING, never MAINTENANCE: background token refresh and the ordinary health mechanics continue for a disabled account so it stays healthy and is not stale when wanted back. Maintenance never lifts the disable. The disable governs selection surfaces — routing, rotation, automatic cooldown probes (a disabled account is never an automatic probe target; probing cannot heal intent) — and only those.

## What lifts a disable

- The operator's explicit re-enable (one click). It clears the operator arm AND any agent disable — the operator's intent to use the account beats a standing agent hold.
- A DELIBERATE reconnect of that account: signing in again is intent to use it. Automatic paths — CLI credential sync, refresh bootstraps, background refresh — never lift a disable, structurally (they do not pass through the deliberate-upsert seam).
- Removal of the account row (the disable dies with the row).
- For timed disables: their own expiry, by derivation at read time.
- A terminal OAuth refresh failure (the chain is known dead) is a STANDING failure disable: no window, no background re-request; only a reconnect lifts it (ruling 27).

## The surface doctrine

Every choosing surface — the account rows, the chat model picker, the routes view, health — shows the TRUE reason at its level: "disabled by you", "turned off by agent <name>", "ignored model", "provider off", "cooling until <time>", "signed in required". Disabled and ignored entries stay VISIBLE and unusable, never hidden. Operator intent reads calm; broken reads broken; the two are never the same colour of message. Each state's copy has one owner — surfaces render the verdict, they do not re-derive it.

## A notice about routing around your intent persists

When the system routes around a model the operator CHOSE -- a pinned model whose provider is switched off or that they have since ignored -- or around a switched-off chain primary, the transition card renders on EVERY turn until the operator changes the model themselves. (An ignored model that nobody pinned is the exception: see the next section.) The system never quiets it on their behalf (operator, 2026-08-20: "this keeps the user informed, and allows them to make the decision - hiding it will just cause massive confusion, better they correct manually"). The pinned choice survives the outage organically: nothing clears it and nothing restores it; when the provider returns, the same pin serves because it was there all along. A concrete pick pins even when it equals the resolved default -- the default is a derivation that moves; the operator's choice must not move with it.

## Your own ignore is not news on a default selection

Ruling 25 (operator, 2026-08-20, verbatim): "no, we dont need to see ignored models in general (hence ignored)" then "yes, unless you pinned it". Generalised the same evening (operator, verbatim): "yes, i agree: 'silence operator-caused displacement on default chats (provider-off joins ignore), keep the cards for pinned chats and real faults, and give those the explainer.'"

- A chain resolving past an operator-IGNORED model, or past a model whose PROVIDER the operator switched off, on a default (inherited) selection is SILENT: no card, on any turn. The operator's own setting is never news, and the picker already shows what serves.
- The card shows ONLY when the chat is pinned to (or the user explicitly picked) that ignored model and is not getting it: "You've ignored <model>", on every turn until they change the model (the previous section's logic). An ignored model never serves, pinned or not ("hence ignored"): the pin is routed around and KEPT, exactly like a pin on a switched-off provider, and pinning an ignored model is refused at write time in the same calm voice.
- Unchanged: fault and recovery cards, context-too-small, the provider-level cards, the previous section itself, and the capitalised family for every sentence that still renders. The card's second line is one complete sentence owned by `displacement.ts` ("You've ignored <model>" / "You've switched off the provider of <model>"); no surface composes it from a cause code -- "you've ignored X" printed for a switched-off provider was exactly that defect.
- Every card that remains carries the explainer: the turn's real decision walk as ordered trace rows (`ref`, `outcome` skipped/failed/served, `reason` in the canon vocabulary, `until` when clocked) and one composed `why` -- what happened, why (your setting, or the fault with its reason), what you can do (re-enable, unignore, reconnect, wait, fix the route, pick another model). `displacement.ts` composes both; the chat card, the agent's models tool and the CLI render them verbatim. A refused switch carries `why` alone (no walk happened).
- Open with the operator (not decided here): whether the chat-input picker hides ignored models.

## A fallback is not a pick

Operator, 2026-08-20 evening: semantics stay "follow unless picked"; on the promotion rule, verbatim: "ok do the change".

When a turn falls over to a fallback model, the session's stored selection is written (promoted) ONLY when the selected model's own failure was durable -- `billing`, `auth`, `auth_permanent`, `model_not_found` -- so a dead primary stops being re-tried on every send and the picker shows what now serves. A TRANSIENT fault (`overloaded`, `rate_limit`, `timeout`, unknown) never promotes: that would be a pin the user did not make, and the chat would never return to its primary on its own (live, 2026-08-20: the main chat fell to kimi-k3 during an overload drill and stayed there). After a transient fallback the selection is untouched and the next turn re-resolves from the chain primary organically. The fallback card (recovery framing, with the explainer) is the whole record of the event.

An account picked for the chat is a pick as well, with a model of its own or without one. A fallback that answers in its place answers that turn alone: the account stays the chat's, and the next turn asks it first.

## Every account before the next model

Operator, 2026-08-21, verbatim: "all fallovers should check the other accounts if they can obviously.. unless it's provider off, it's meant to fan out to all accounts that could serve the model in the chain before quitting." (Ruling 27.)

- On any dispatch failure of a model, every usable sibling account is tried -- at account SELECTION (credential resolution) and at the prompt/assistant stage alike -- before the walk moves to the next model. The first account's error surfaces only when no usable sibling remains; then, and only then, the provider-level sentence ("every usable account was rejected") is true.
- Exceptions, each because another account cannot help: the provider is switched off (no account is a candidate); an account the operator switched off (never a candidate, never a probe target); model-property failures (context too small / fit, model not found).
- A terminal-dead account stays out until reconnect: no lapsing window, and no background sweep asks its chain to refresh.
- Ruling 27 now reads "every ROUTABLE account": an account placed in the not-routable list is not a candidate for the walk or for the account order (Frank, 2026-11-13: "an API-key account that is not routable is never a failover target"; `account-routability.ts`). An API key is placed once for each kind it serves, when it is added: not routable where a subscription or an included account covers the kind, routable where nothing else does, and never re-evaluated (Frank, 2026-11-14); a use that can bill stays off until the last step of adding confirms it. A not-routable account serves when chosen on purpose: the user's `/model provider/model@profile` pin. A turn that ends on a limit names the key that could have answered and the two ways on. With nothing routable left, the chat reads "Select a model" and any other turn fails with a card naming the fix; routing never falls back to a not-routable account. An instance with only API keys is unchanged.
- A MODEL has its own switch for each kind (`model-routability.ts`; Frank, 2026-11-12, 2026-11-14 and 2026-11-15): "always" (the operator allowed it), "never" (blocked) or "off" (turned off for that kind alone, every kind but chat: off like an ignore, for one kind, so it serves nothing there and a pin or a call that names it is refused, saying how it comes back; its other kinds are untouched), stored apart from the kind's order. One rule, `resolveRowRoutability`, takes the kind and answers in one order: off, then a model the operator allowed (automatic even when its account is kept out), then the account's place for the kind, then a model the operator blocked, then nothing above (automatic). A blocked model is never chosen by the default, a role, a need, Auto or a fallback, and is still served when chosen on purpose (a pin, one call naming it, the first model of a rule the operator wrote). The router, the walk, Auto and the picker's mark all ask it, so they never disagree. It is not an availability state and not a hard block: it is kept apart from the ignore, which refuses a pin. An agent that pins a blocked one for itself or for what it starts asks the operator on a card first (`model-pin`); one call of another kind that names such a model asks the same way (`model-pin` with the kind, its yes for that one call; Frank, 2026-11-16). Switching an account off for a kind is the last word: the models allowed one by one from its provider's last account go with it.
- This closes divergence D2 of the routing/fallover walk map ("two 'try the next thing' policies, one reason vocabulary"): the account layer fans out on every account-benching reason (canon reason-policy `benchesProfile`), and the model layer leaves a provider only after that fan-out is exhausted.

## Ruling 28: the walk stops when the instance is not accepting work

A `GatewayDrainingError` — this instance is draining for a restart — is neither a model fault nor an account fault. It carries the reason `gateway_restarting`, whose policy row is all-false: nothing is benched, nothing is skipped, nothing is probed, because no account did anything wrong.

The walk STOPS on it rather than trying the next model. That is consistent with ruling 27 rather than an exception to it: ruling 27 says every usable account is tried before the next model, and a draining runtime makes no account and no model usable. Walking the chain anyway only manufactures "All models failed (N)" for a condition that is not about models, which is exactly what a customer read as a broken configuration (#542).

It also names the end of a walk whose earlier models were skipped or failed: the refusal is what ended the turn, so the card names the restart and not the first model's trouble. Whether the message may run again is a separate fact (`nothingRan` on the refused attempt), true only when the walk had started no model.

Detection is by error CLASS (`isGatewayDrainingError`, beside the class in `process/command-queue.ts`), never by matching the message text, and the card names no provider: nothing about this failure is about a provider, and naming one sent a customer looking for a Groq account they never had.

Confirmed by {90d} on 2026-08-22 as a reading of ruling 27, and flagged to the operator as a confirmation they may overrule, ruling 27 being theirs.

## Agent tooling

Agents get READ access to this state (the providers/models tools report the true verdict, including who disabled what), so an agent asked "is the Pro account on?" answers truthfully. CHANGING the state stays with the operator in the UI; the agent write arm's semantics are settled above and stay dormant until the operator turns the capability on. The governing sentence: seeing the state and changing it are separate capabilities, and the tool must say which one it has — a tool that reports state must state plainly that it cannot change it, and a write verb appearing in its actions is a deliberate decision, never a drive-by addition.
