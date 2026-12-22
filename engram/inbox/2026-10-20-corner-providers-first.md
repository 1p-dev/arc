# Provider status comes first in the status corner (B74, 2026-10-20)

Lane `lane/corner-providers-first`, branched from `origin/main` at `f7da91c995`. Not pushed and not on dev-host when written.

## The ask

The operator, 2026-10-20: "in the top right corner notification elements, always put providers first in the list, and the notification icons/panels". Recorded as an internal plan.

## What changed

- `ui/src/lib/providers-first.ts`: `providersFirst(items, isProvider)`, a stable partition (provider items in their own order, then the rest in theirs; the input is not changed). It is the one place that decides what "first" means for a list in the corner.
- `ui/src/components/shell/corner-items.tsx`: `PROVIDER_STATUS_WIDGET_KEY` ("providers", now the provider status widget's key) and `orderCornerWidgets(widgets)`, which applies the rule with "is the provider status widget" as the predicate.
- `ui/src/components/shell/ShellCorner.tsx`: the chosen widgets (the desktop pill's readouts, the phone's round forms, the icon widgets) and the chevron menu's rows both go through `orderCornerWidgets`.

On dev-host with the defaults, the desktop pill read "N running | providers | resources | N jobs" while agents ran; it now reads "providers | N running | resources | N jobs". The chevron menu lists Provider status first, then Running agents, Token usage, Resources, Jobs, Scheduled, Notes and any agent widgets. A phone already showed the provider circle first with the default layout; it now does with any stored layout.

It is a display rule, like B33 and B43. The stored `shell.corner` layout, `DEFAULT_ITEMS` (B44, still `running, providers, resources, jobs`), `CORNER_WIDGETS` (the mock's order) and `insertInRegistryOrder` are unchanged. Nothing is migrated, ticking a widget still writes it at its registry position, and a rollback shows the old order.

## What did not need changing, and why the bell is unchanged

- The provider panel (`ProviderStatusIndicator`) already draws its provider tiles, in the operator's provider order, ahead of the Background services tile.
- The resources panel, notes and the panels toggle hold no provider items.
- The bell's panel (`OperatorInbox`, Operator Alerts) lists command approvals, then project groups (`groupNotificationsByProject`, newest group first) of pending asks, unread notices and job mailbox alerts. None of them is marked as a provider's:
  - The sign-in failure cards (the terminal one from #453 and the 24-hour transient one from #14, `runtime/src/gateway/provider-terminal-notices.ts`) and the credential-degradation card (`credential-degradation-notices.ts`) are `connection-status` system entries on the main session. They render in the main chat as "<account> connection failed" and never reach the bell.
  - The credential-degradation operator alert (`credential-degradation-watcher.ts`) does reach the bell, as a critical notice with `source: { kind: "agent", agentId: "system" }`, and it covers channel credentials as well as provider keys.
  - Agents' own `operator_notify` notices about providers are free text.
  So ordering the bell by provider would need a structured marker on provider notices (a `provider` source kind or a topic field), and probably a decision to send sign-in failures to the bell at all, which fans out to the operator's external channels. Both are the operator's call; a text match would break the "never gate behaviour on English" rule. Once such a marker exists, the bell applies the same `providersFirst` with that predicate.
- Toasts also sit at the top right (`components/ui/sonner.tsx`, `position="top-right"`), but sonner stacks them by arrival and they are transient, so they were left alone.

## Tests

- `ui/src/lib/providers-first.test.ts`: every arrival order of a mixed list (all 120 permutations of five items) puts the provider items first with each group's own order kept; a list without provider items and an all-provider list come back unchanged; the input is not mutated.
- `ui/src/test/shell-corner.test.tsx`: `orderCornerWidgets` over every permutation of five built-ins and with agent widgets; the desktop pill for four stored orders (agent readout included) with no `ui.prefs.set` and the mirror unchanged; the phone's round row for a stored order with provider status last; the menu's order, ticks, previews and the tick-to-write test moved to the new indices. With the predicate disabled, 9 of the file's 52 tests fail.

Checks, under `scripts/lock.sh` test-runner: `npx vitest related` on the changed files plus the shell and header suites (shell-corner, header-geometry, page-shell-header-order, skip-to-content, provider-status-readout), eslint on the changed files, and `npm --prefix ui run typecheck`.

## Curation follow-up

Quick corrections made: `runtime/assets/skill-data/ui-header/SKILL.md` says provider status comes first and lists the chevron menu in its new order; an internal plan has B74.

Obvious related files: an internal note (the corner and its panels), `engram/concepts/projects/operator-channel.md` (bell notices and their sources), `engram/events/2026/10/2026-10-13-shell-b68-phone-jobs-round.md` (the round forms' order).

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
