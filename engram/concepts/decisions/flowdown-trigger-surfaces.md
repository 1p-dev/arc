---
created: 2026-04-21
updated: 2026-04-24
---
# Flowdown Trigger Surfaces

Flow triggers are managed through Flowdown, not as separate job-level primitives. A one-step flow with `RUN JOB` is the intended way to trigger a job, because it preserves retries, error handling, operator escalation, and audit in one surface.

## Event Primitive

The `event` trigger primitive sits beside `cron`, `poller`, and the deferred `webhook` primitive. It is passive: it watches registered subscriptions and fires only when an external caller dispatches a normalised channel message. It does not need a scheduler.

Primitive-specific errors belong in lint rules at parse time, not in runtime `watch()` throws. The first event rules were:

- `filter.text` and `filter.textRegex` are mutually exclusive.
- `source` must be `channel` in v1.
- `filter` is required; `{}` means intentionally match all.

Normalised channel messages should reuse the operator-channel inbound shape: channel, chat or conversation id, sender id, message id, raw payload, message type, and text.

## Library And Scheduled Surfaces

The Flows page has a Library tab as the single trigger management surface. Scheduled Tasks shows active flow-cron triggers for discovery, but mutation routes back to the Library.

State should be visible wherever the operator is looking: aggregate dot or red cross on the info icon, per-trigger badges in library rows, structured rows in the info panel, and coloured schedule chips on Cron.

Use path-based tabs such as `/manage/flows/library`; reserve query parameters for view parameters such as `?flow=...&ws=...`.

Use "View N disabled" toggles for mixed active and dormant collections. The default view should answer "what is happening now?"

## Lint And Runtime Separation

Runtime terminator scoping and visual graph reachability must distinguish the main path from branch and handler text. Static analysis may overestimate edges for warning purposes; runtime execution must only follow keywords on the active path.

## Follow-ups

- Wire the channel-plugin inbound hook to dispatch normalised messages into the event primitive.
- Add a `flowdown.dispatch_channel_event` RPC for testing event dispatch and for a UI test-fire button.
- Define `consume: true` semantics with the channel plugin so matched flow subscriptions can claim messages when intended.
- Add an operator confirmation step before enabling triggers created by an import or authoring flow.

## History

- 2026-04-21: Event primitive designed and implemented.
- 2026-04-24: Library tab, trigger management tools, flow cron discovery, lint visibility, and single-surface trigger decision captured.
