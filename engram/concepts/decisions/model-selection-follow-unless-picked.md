---
created: 2026-08-21
updated: 2026-09-13
---
# Follow unless picked: pins, defaults and the queued change

The model-selection contract shipped in v0.3.165. One sentence: **a chat follows the default until somebody picks, and a pick is durable.**

## Pinning

- **A concrete pick pins, even when it equals the resolved default.** The default is a derivation that moves; the operator's choice must not move with it. Picking today's default and having it silently follow tomorrow's is the defect this rule exists to prevent.
- **Re-clicking the pinned model un-pins it** and returns the chat to following the default.
- The **Pinned** tag is keyed on the stored override, not on whether the current model happens to match the default.
- The picker carries a **"Default (currently <friendly name>)"** row, and the action labels read **Pin** and **Un-pin** rather than a generic select.
- Pinning an ignored model is **refused at write time**, on `sessions.patch` and `/model` alike, in the same calm voice as every other operator-intent message. The refusal carries `why` and no trace, because no walk happened.
- A pin routed around is kept, never cleared. See [displacement cards](routing-displacement-cards.md), ruling 24.

## Promotion, and why it is narrow

Ruling 26: a fallback is not a pick. The stored selection is written only after a durable failure of the selected model (`billing`, `auth`, `auth_permanent`, `model_not_found`). A transient fault never promotes. Full reasoning in [displacement cards](routing-displacement-cards.md).

## The queued change

Changing the model while a turn is running shows as a queued change in the UI.

- **It is a UI-side wait only.** `sessions.patch` applies the change immediately server-side; the queue exists so the user is not told their choice took effect mid-answer.
- **It is removable**: the queued row carries a path and an ×, reverting the pending choice, and clicking the currently active model retracts the queue outright.
- **Idle changes still queue.** Ruled by the operator, verbatim: "no, it should queue like the others". Consistency of the surface beat the micro-optimisation of applying instantly when nothing is running.

## September 2026 agent and scheduled-work choices

Every non-sandboxed, non-passthrough agent can inspect and change its own
session model and effort; it should do so only when an operator instruction
requires it. A model/effort named for `teammate start` or a worker spawn is
strictly admitted and written before the child begins. Unknown or disallowed
models refuse by name and the failed spawn removes its partial row and claim;
never silently fall through to a paid model.

The shared authority is `session-model-authority.ts`: session pin, then
one-shot spawn choice, role default, then routing chain. Scheduled work needs a
separate run tier **above** a long-lived session pin: a cron payload names each
fire, while a spawn choice names a new session once. Payload admission is
strict, but an admitted provider outage falls through the routing chain so a
three-a.m. job does not die merely because its provider is unavailable.

Failover must not overwrite the selected pin or erase `modelInitiatedBy`; the
pin expresses intended routing and serving-model UI must show the actual run.
See the 2026-09-09 and 2026-09-10 event records for the probe findings.

## Related

- [The availability precedence ladder](availability-precedence-ladder.md)
- [Displacement cards](routing-displacement-cards.md)
- [Routing store facts](../problems/routing-store-facts.md)
