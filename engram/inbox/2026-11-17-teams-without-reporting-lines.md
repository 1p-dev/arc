---
date: 2026-11-17
kind: event
tags: [teams, team_members, reports_to, reportsTo, manager, worker, isManagerRole, team_list, show, panels, team tab, clearRetiredReportingLines, reconcileTeamsAtBoot, boot-restore, rollback, schema version]
topic: A team member reports to no one; the retired column stays for rollback images and the teams boot step clears it; team_list shows a team live in the chat or a tab
---

# Teams without reporting lines: the runtime half (2026-11-17)

Task: an internal plan (Frank, 16 and 17 November: a team is a group of agents, each a manager or a worker by nature, with no reporting lines; any structure is an arc division's). The UI half is a separate Sonnet lane from `.local/arc-build/teams-ui-brief.md`.

## Two different reportsTo

- `team_members.reports_to` (core Teams) is retired. A session's `reportsTo` (its place in an arc, read through `leadKeyOf` in `runtime/src/sessions/session-lineage.ts`, moved by the arc tools) is a different field in sessions.db and was not touched. Grep hits for `reportsTo` outside `runtime/src/teams/` and `runtime/src/agents/tools/teams/` are almost all the session field.
- Manager or worker is the role: `isManagerRole` (`runtime/src/sessions/session-role.ts`), the same test Arc applies to a session's role and `team_admin`'s access check already used.

## Retiring a column safely

- The column stays, in a fresh table too: an image a tenant can roll back to selects it, and `ensureTeamsSchema`'s `CREATE TABLE IF NOT EXISTS` would not add it back for that image.
- **The clear lives in the teams boot step, not in the schema step.** A pending restore (`applyPendingRestore`, `cli/gateway-cli/run.ts`) runs after 1p.db's first open (the migration) and before the gateway's `teams:reconcile`. A clear on open left an older backup's lines in the column for the rest of that boot; a member removed then, followed by a rollback, would have made the old image refuse every write to that team (`team_reports_to_invalid`). Found by the independent review. `clearRetiredReportingLines` (store.ts, the tables' one owner) runs first in `reconcileTeamsAtBoot`, logged as `team-reporting-lines-cleared`.
- The schema version still moves (`TEAMS_NO_REPORTING_LINES_SCHEMA_VERSION`) although no table or row changes in the migration: the pre-migration copy is taken only when the version moves, and it is what keeps the old lines once the boot step has cleared them.
- Moving the head of the version chain breaks the previous head's test, which pins `PLAYER_ONE_DB_SCHEMA_VERSION = <its constant>` in source (`memory-copies.migration.test.ts`); move that assertion to the new version's test.
- The wire keeps accepting `reportsTo` on `teams.create` and `teams.member.set` and drops it, only while the Teams page's member sheet still sends it (the TypeBox objects are closed, so removing it would refuse the old page's save). Drop it once the UI lane lands.

## Showing a team

- `team_list` with `team_id` and `show`: `chat` answers `shown: "chat"` for the web chat to draw a live team view under the call; `tab` opens a panels tab of the new kind `team` (`source: { teamId }`) through the panels service, focusing the one already open. A channel turn gets a note to put the team in words.
- The panels service checks a team tab for an agent opener by `team_list`'s rules (sandboxed refused, then `mayReadTeam`, moved to `runtime/src/teams/read.ts`); the operator opens any team. The `panels` tool's own schema was not given `team`, so `team_list` is the agent's one door.
- `fitPanelTitle` (`runtime/src/panels/state.ts`) is the one tab-title fitter; ui-cards' card tabs use it too.
- The tool surface pin (`platform-tests/unit/agent-tools-surface.json`) holds description hashes: the first 16 hex of sha256 over the description string, which can be computed from the source literal without running the test.
