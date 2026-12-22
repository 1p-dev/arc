---
date: 2026-11-17
topic: harnesses.pool.get, the read the Admin Harnesses page builds on
---

# `harnesses.pool.get`: one harness's pool for the Admin Harnesses page (2026-11-17)

Arc build lane after the harness account pool landed (an internal task, "Settled with Frank"; the pool is `runtime/src/gateway/harness-pool/`, see an internal note). The UI lane's brief with the exact shape is `.local/arc-build/harnesses-page-brief.md` (gitignored).

## The RPC

`harnesses.pool.get`, params `{ harness }` (the `harness:<name>` scope's name, `[a-z0-9][a-z0-9_-]{0,63}`), `operator.read`, read-only. Handler `runtime/src/gateway/server-methods/harnesses.ts`; the view is `runtime/src/gateway/harness-pool/view.ts`. It answers `{ harness, scope, rule, onLimit, pools, sessions, now }`:

- `rule`: the `RoutingRule` as stored, found by `findHarnessRule` (`harness-pool/limit-option.ts`, extracted from `readHarnessOnLimit` so the page and the endpoint read the same rule: the router's resolution for `{ scope: "harness:<name>" }`, else the first enabled rule naming the scope). `onLimit` is the effective option (absent reads `fallover`).
- `pools`: one per provider of the rule's chain, in chain order. Entries are read as the router's compiler reads them (`splitTrailingThinkingLevel`, then `resolveModelRefFromString` with `buildModelAliasIndex`), so a bare id or alias names its provider; a `{ role, provider }` rule names its provider; with none, the harness's own (`harnessProviderOf`, `agents/harness-model.ts`: claude -> anthropic, codex -> openai-codex, gemini -> google). Each pool is `readPoolStanding` (profileId, canBill, restingUntil, reason) plus the account's display name.
- `sessions`: rows with an `acp` block whose `acp.agent` is the harness, trashed chats left out (the trash check runs on the harness's rows only), newest activity first: sessionKey, label, state, mode, `liveTurn` (the manager's `hasLiveTurn`), halted, lastActivityAt, `accounts` (the pool's sticky account per provider, by the session's live seat keys, shown only while it is still in the pool) and `waiting` (through `harnessWaitOf`).
- The rule, the accounts and each session's seat keys are read on their own (`readOr`): one that throws is logged `evt=harness-pool-view-part-unread` and left empty.

The page writes the rule through `routing.set` (ADMIN, whole table) as Advanced Routing does; there is no harness-specific write. Accounts are Admin, Accounts' (`providers.setAccountPlace`), and a rest is lifted with `cooldowns.clear`. The `cooldowns.changed` broadcast is the cue to re-read.

Adding a core handler also means: classify it in `gateway/method-scopes.ts` and add it to the pinned list in `gateway/server-methods-list.test.ts` (the hello frame's advertised methods), or that test fails.

## Review findings taken (independent review, Opus)

Parsing chain entries by cutting at the first `/` missed bare ids and aliases, so the claude harness's anthropic pool could vanish from the page; `listRefModels` (`agents/routing/list-ref.ts`) is the one reader of a rule's `use`; a sticky account that left the pool showed until the key's next request; and one unreadable part took the whole page down. All fixed before landing. Not taken: per-session heartbeat time (the heartbeat stores none).

## Curation follow-up

Related: an internal note, an internal note, `runtime/assets/skill-data/config-routing/SKILL.md` (onLimit on the harness rule).

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
