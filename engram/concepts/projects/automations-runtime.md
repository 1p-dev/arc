---
created: 2026-05-19
updated: 2026-09-30
---
# Automations Runtime

The Node-RED automations surface is embedded through the gateway and must resolve runtime assets from the deployed layout, not from source-tree assumptions.

## UI Surface

- The automations iframe must use the gateway origin, not the current page origin.
- Cross-origin framing is acceptable here because the gateway owns the authenticated runtime surface and the UI is just embedding it.
- Operator-only surfaces should use two-stage gating: route/menu visibility first, then server-side permission checks for the actual capability.
- The Development sidebar menu is the pattern for grouping these operator-only surfaces without exposing them to normal users.

## Runtime Dependencies

- Do not assume bundled `__dirname` points at the original source directory.
- Docker build stages must not wipe `node_modules` after installing runtime packages needed by the embedded service.
- Runtime dependency resolution should be layout-agnostic so the same build works in local source, bundled plugin, and deployed container layouts.

## Cron Status

Cron run state is two-axis:

- Run status answers whether generation produced a result: `ok`, `error`, or `skipped`.
- Delivery status answers whether the output reached a target: `delivered`, `not-delivered`, `unknown`, or `not-requested`.

A delivery miss after successful generation can remain `status: ok` plus `deliveryStatus: not-delivered`; a missing destination has `errorKind: delivery-target`, while a non-best-effort send throw remains a generic error. Owner notices consume the separate producer-owned `CronRunDeliveryOutcome`, so stale suppression and best-effort misses do not become false failure alerts. Incident notifications, cancellation neutrality and recovery after three successes are specified in [[scheduling-and-webhooks]].

Agent tools and UI forms must preserve the full gateway session-target model (`main`, `isolated`, `current`, `session:<id>`), even if the UI does not offer every value for new jobs.

Precise scheduled work belongs in cron. Approximate or ambient monitoring belongs in Sentry. A reminder from web chat should ask for a notifying channel instead of trying to deliver to the web surface.

Several clock times or weekday/time combinations belong to one `times` job with multiple rules, not cloned tasks. Its timezone is schedule authority; model-facing Current time uses `operatorTimeZoneForTurn`, including UTC privacy for hosted/sandboxed runs. Editor-only changes must preserve interval anchors and absent cron zones. See [[scheduling-and-webhooks]] and [[persistent-instruction-scopes]].

One-shot `at` schedules need an explicit offset or UTC timestamp. Do not rely on `schedule.tz` for `at`. Past one-shot times should be rejected on add.

Cron delivery does not currently resolve Player One contact names. Use raw addresses or channel/provider identifiers until the contacts read path is available to the gateway delivery resolver.

Cron jobs can self-manage only through server-resolved self-actions keyed from the calling cron run session, not by guessing their own ids. Durable attempt counters need schema and service support and should increment inside the cron service lock. Tool-side read-then-patch is racy against the runner's own store writes.

Adding cron gateway methods requires scope and method allowlist registration in addition to the server method implementation. A method missing either can look like an unknown or unauthorised RPC even though the implementation exists.

Cron `run` enqueues asynchronous work and returns before the agent turn ends. Tests should poll state or watch deletion rather than assuming the CLI blocks. Per-run cron sessions can be reaped, so run-history transcript links may be correctly formatted but ephemeral.

## Automations Hub

The Automations Hub is the aggregate surface for flows, jobs, and cron. It normalises all sources to one card model, orders active work first, and keeps filtered tabs consistent with the client-side bucket rules. If an Overview bucket includes server views that a filtered tab omits, cards disappear between tabs.

Cron is gateway-owned and does not ride the orchestration event stream, so the hub needs separate cron polling while jobs/flows can refresh from orchestration events.

Job active-state membership should be shared with the Jobs list. Use the central `isActiveJobStateKey` helper rather than scattering raw state checks, so working, needs-input, attention, recovering, and paused states stay aligned between the hub active bucket and job-card styling.

## Reusable Preview Surfaces

Compact dashboard automation previews should reuse the hub feed and card model rather than building a second jobs-only or cron-only summary. Use a capped plain stack for dashboard panels; reserve the hub for full filtering and pagination.

## Cron Descendant Runs

Cron finalisers that wait for descendant subagents must scope both the wait and the active-count gate to the current run. A stale never-ended descendant from an older run must not block delivery of a later successful run.

## History

- 2026-05-19: Added gateway-origin iframe rule, Development menu gating pattern, and Node-RED dependency/layout fixes.
- 2026-06-16: Added cron run-vs-delivery status model and session-target preservation rule.
- 2026-06-19: Added Automations Hub aggregate-feed rules and run-scoped cron
  descendant finaliser guidance.
- 2026-06-20: Added dashboard preview reuse of the Automations Hub feed/card model.
- 2026-06-23: Added cron-vs-Sentry lane, one-shot timezone, and contact-resolution guidance.
- 2026-06-25: Added cron self-management, method-registration, async run-test,
  and ephemeral run-session link rules.
