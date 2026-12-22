# Admin > Harnesses global manager page, agreed RPC contract, and UI traps (T-1214)

**Date:** 15 Dec 2026
**Scope:** `ui/src/pages/admin/AdminHarnesses.tsx`, `ui/src/pages/admin/harnesses/*`, `ui/src/gateway/harnessManager.ts`, `ui/src/components/pools/HarnessPoolChip.tsx`, `ui/src/components/assistant-ui/thread/composer.tsx`

## Architecture and structure settled

`/admin/harnesses` is now a 4-tab global harness manager with one owner per fact (replacing the earlier single-page and Overview/Sessions drafts):

- **Coders** (`/admin/harnesses`, default tab): every coding agent grouped by project, showing harness, inline Move machine picker, effective payer (account pool with source provenance or machine sign-in email), optional seat readout, and live chat links. Under the standing company-separation rule, any coder linked to multiple projects renders as a warning on its row, inside a warning group, and in the Coders tab badge count.
- **Machines** (`/admin/harnesses?tab=machines`): every registered computer (`local`, paired Sidekick computers, SSH servers), live running count, optional seat ceiling (`Limit (optional): None` by default; never implies a fixed seat count), Antigravity coder sign-in stores per machine (`Isolated store`; under D-1215 Arc never reads the operator's desktop app sign-in, so on Windows only the coders' own file store appears), per-sign-in weekly and 5-hour quota (`agy usage --json` on 1.5.30+, else `Not reported`), limit hits today, coder links back to Coders, and the default Antigravity machine picker.
- **Harnesses** (`/admin/harnesses?tab=harnesses` plus per-harness configure deep-links at `/admin/harnesses/<name>`): one-line Antigravity summary linking to Machines, and endpoint-routed fallback defaults (bound Account Pool, model chain, At a limit, Reporting/Connectors) linking to Accounts & Pools and per-harness configure views.
- **LLM Endpoints** (`/admin/harnesses?tab=endpoints`): existing OpenAI/Anthropic-compatible endpoints surface (`/admin/endpoints` redirects here).

## Agreed 5-part gateway RPC contract behind `ui/src/gateway/harnessManager.ts`

All runtime reads and writes for the page sit behind one typed `HarnessManagerDataSource` interface (`createGatewayHarnessManagerSource(gw)` in production, injectable via `HarnessManagerSourceProvider` in tests/galleries). Until an RPC returns `{ ok: true }`, missing fields render a quiet `Not available yet` and never show fake values:

1. `machines.list` / `machines.get` (READ, #1377): returns `MachineListItem[]` with `connectionState` (`online | offline | unprobed | damaged`), `runsCommands`, `runningCount` (deduplicated union of held `machine:<name>` seats and live harness sessions), `queuedCount`, `seatLimit: number | null`, `seats`, and `unlistedComputers`.
2. `harnesses.overview.get` (READ, #1383) and O(1) `harnesses.pool.effective` (READ, #1383): returns bounded coder rows with `projects`, `effectivePool` / `effectivePoolByProject` preserving `resolveEffectiveHarnessPool` fail-closed `unreadable: boolean`, `runningSessions` capped at 25 newest live sessions, and `availableMachines`. `HarnessPoolChip` in `composer.tsx` calls `harnesses.pool.effective` with the live `sessionKey` so the composer reflects session -> project -> coder -> harness precedence and stays visible with a warning tone when a pool is unreadable.
3. `machines.seatLimit.set` (ADMIN, operator-only): `{ name, limit: number | null }` (integer `1..1000` or `null` to clear to `None`), paired with the `machines` tool action `set_seat_limit`.
4. `harnesses.signIns.list` (READ, cached), `harnesses.signIns.refresh` (READ, 60 s floor), and `harnesses.signIns.reauth` (ADMIN, operator-only, #1386): returns per-store entries for coders' own isolated stores only (`storeId`: `default` on POSIX, `file` on Windows; `isolated: true`, `label: "Isolated store"`). Per decision D-1215, Arc never probes or displays a desktop app sign-in.
5. `harnesses.quota.get` / `harnesses.quota.refresh` (READ, #1381): per-machine/per-store Antigravity quota snapshots with optional `storeId` joined via `lookupSignInQuota` (`${nodeId}:${storeId}` with fallback to `nodeId`).

## Key runtime and UI traps discovered

- **Moving a coder to another machine narrows `mayChange` if omitted (`runtime/src/agents/agent-harness/creation.ts`):** When `agent.harness.set` moves an `"anything"` agent onto a paired Sidekick machine without passing `mayChange`, the runtime resets `mayChange` to `"folder"`. On the Coders tab, moving a machine opens a confirmation dialog showing `HARNESS_RESTART_NOTE` ("Saving restarts its open sessions at their next message.") and sends `{ machine, mayChange: coder.mayChange }` so the operator's move never silently reduces agent permissions.
- **Radix `SelectTrigger` `[&>span]:line-clamp-1` wraps flex children:** Putting an icon + text inside a `<span>` inside `SelectTrigger` turns the `<span>` into `-webkit-box`, stacking the icon above the text. Use a `<div>` wrapper inside `SelectTrigger` instead.
- **`ResponsiveTabHeader` duplicates tab buttons in a hidden measurement row:** Querying `[data-harnesses-tab]` across the whole document matches both the visible tabs and the `aria-hidden="true"` measurement clone. Tests must scope to `[data-tab-header-tabs="true"]`.
- **Vitest ESM mocks and transitive `harnessPool` imports:** `HarnessPoolChip` imports `useEffectiveHarnessPool` from `harnessManager.ts`, which imports `HARNESS_POOL_METHOD` and `HARNESS_POOL_POLL_MS` from `harnessPool.ts`. Any test mocking `@/gateway/harnessPool` must include those exported constants alongside `useHarnessPool`.
- **Monochrome harness SVG icons in dark mode:** Monochrome logos (`antigravity`, `codex`, `copilot`) require `dark:invert` in `HarnessLogo`.

## Curation follow-up

Updated `runtime/assets/skill-data/ui-harnesses/SKILL.md`, `web-ui-pages/SKILL.md`, `admin-ui-pages/SKILL.md`, `ui-admin/SKILL.md`, `ui-assistant-sitemap/SKILL.md`, and `docs/technical/reference/ui-routes.md` in PRs #1382 and #1385. Obvious related Engram nodes: an internal note, an internal note, [2026-11-17-admin-harnesses-edits-the-list.md](./2026-11-17-admin-harnesses-edits-the-list.md), and `runtime/src/gateway/harness-pool/effective-pool.ts`. This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
