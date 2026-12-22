# Teams: duplicate a team (2026-11-13)

Decision: an internal plan, "A division or a team clones in one step, as an independent copy that reuses the same agents"; an internal task, for the 4.0.25 tag. Operator: "we should be able to clone a team easily", "so we can make adjustments without changing teams for other divisions", and "re-use agents - so they can build up memory". Reference: `docs/technical/subsystems/teams.md`, "Duplicating a team".

## What was built

- **Store.** `duplicateTeam` in `runtime/src/teams/write.ts`, with the rows written by `copyTeamRecord` in `store.ts` (the tables' only owner) in one transaction: a new id, the name given, the source's summary and description, every member row as it stands (agent, role, title, summary, description, reports to, position) and the source's projects that exist (`teamCopyProjectIds` in `project-links.ts`, else the Default Project). Nothing links the copy back. A name a team in any of those projects has is refused `team_name_taken` with `field: "name"` (`teamNameTakenRefusal` in the new `teams/names.ts`, which also owns `sameTeamName`, the trim, NFC and case fold the tool's create check used privately). Members are not re-checked against the registration: they were checked on joining the source. An optional caller id makes a resend answer the copy, as on create. `teams.changed` announces the copy.
- **Gateway.** `teams.duplicate { teamId, name, id? }`, WRITE, beside `teams.create` (`rpc.ts`, `rpc-schema.ts`, `method-scopes.ts`, the advertised list in `server-methods-list.test.ts`).
- **Tool.** `team_admin` action `duplicate` (`team_id`, `name`). Permission is `teamDuplicateRefusal` in `access.ts`: the main agent, or a member whose role in the source team is manager (`isManagerRole`), so a manager can clone the team it runs. It shares the change rule's sentences with the verb "duplicate". This is the call Arc's `arc-clone-division` can make; nothing Arc-specific is in core.
- **UI.** Duplicate team… in each row's menu on the Teams page and in a team's Team actions menu (`useTeamDuplicate.tsx`, `DuplicateTeamSheet.tsx`, `copy-name.ts`). One field, the name, suggested as `<name> copy` / `<name> copy 2`; Duplicate opens the copy's page with a toast; a name refusal shows under the field; greyed out in All projects like New team.

## Gotchas

- The suggestion reads `teams.list` with no project. After a duplicate, `settle` invalidates every teams query, but the inactive all-teams list keeps its old data until its next mount, so a sheet that rendered at once from the cache suggested "Research copy" again. The sheet waits for `fetchStatus === "idle"` before mounting the form, and latches, so a later refresh never unmounts what is being typed.
- `store.ts` is past 300 lines; the copy could not move out, since `store.one-owner.test.ts` lets only `store.ts` name the tables.
- The pinned team_admin description hash in `platform-tests/unit/agent-tools-surface.json` is sha256 of the description, first 16 hex characters; it can be computed without running the test.

## Verification

`ui/e2e/teams-duplicate.spec.ts` on the teams gallery (which now answers `teams.duplicate` and `teams.member.set`): duplicate Research, land on the copy, rename a member's title, go back, Research unchanged; from the list row, the second copy is suggested as "Research copy 2" and a taken name is refused under the field. Store, gateway, tool and UI tests: `runtime/src/teams/duplicate.test.ts`, `rpc.test.ts`, `runtime/src/agents/tools/teams/team-admin-duplicate.test.ts`, `ui/src/test/team-duplicate.test.tsx`.
