---
date: 2026-11-17
kind: event
tags: [arc, division, co-manager, main manager, arcTeam, arcTeamsLed, decideArcStartTeam, teammate move, reparent, arc.move, dead lead, re-organising]
topic: A division may have several managers: the manager above it adds one, a co-manager reports to that main manager and leads nothing
---

# A division with several managers (2026-11-17)

Task: an internal plan. Frank: "the parent division was the main manager". Option A, no schema change.

## The shape

- **A co-manager is `arcTeam: X, role: manager` with no `arcTeamsLed`.** `arcTeamsLed` stays on the one row that was started to found X, so every "who leads X" lookup (`findArcTeamLeadInTree`, the founding id check, `reparent`, `arc.move`) still has one answer. The main manager is not stored: it is `leadKeyOf` of that first manager, or any manager above it.
- **Start** (`decideArcStartTeam`, `sessions/arc-team.ts`): a start that names an existing division as a manager, from a session that is above that division's lead (new `reaches` fact, wired from `isSessionAncestor` in `team-chat/runtime.ts`, `deps.arcTeams.isAbove`), is not a founding. The new session is `{team: X, role: manager}`, no `teamsLed`, and goes under its starter. The start must name `role: manager`: a start that names a division and no role is a founding's default, and an agent that meant a worker is not handed a second manager (review). From any other session the start still founds, and the caller refuses the taken id. A worker is never added this way: `foundingRefused` still says to move it in. A manager already inside X may still add one under itself (unchanged).
- **Move** (`sessions/arc-move.ts`): `teammate move` with `arcDivision: X` and a manager role, under a manager above X's lead, places the session under that manager as a co-manager. With no `under`, `defaultUnder` (`teammate-move.ts`) puts a manager (the session's own role, or `role: manager` named even for a session already in X) under the caller when the caller is above X's lead, and a worker under X's lead as before. A session already in X with no role named stays where it is (`already_there`). A session above X's lead cannot become one of X's managers.
- **reparent** moves the lead, then every other manager of X (read from the store) that reports to the lead's old manager, each by key under the lead's new manager with `arcDivision: X, role: manager` so they stay in X (review: with `under` left out each would otherwise be placed by its own current parent, and refused). A co-manager that reports elsewhere stays. A new parent that is, or sits below, one of X's managers is refused as a loop before anything moves. The result carries `alsoMoved`. A later refusal (too deep, closed manager) leaves the lead moved and says so, with the `teammate move` call that finishes the job.
- **arc.move** (operator): `under` may be a co-manager of X (`arcTeam === X`, manager role).
- **A dead lead** (`sessions/arc-division-managers.ts`, `chooseDivisionManager`): a move into X with no `under`, and `arc.move` with no `under`, go under the lead while it lives; once it has been stopped (`hasArcSessionEnded`: killed, a manager's halt or a recorded abort, with no turn going or waiting) they go under the first live co-manager in reach; with none alive the move is refused. This is narrower than `holderHasEnded`, which a label take-over reads and which also counts a failed or timed-out last run: such a session is idle and wakes on the next message, and a single-manager division must not start refusing moves because its lead had one provider error. A named `under` is the caller's own choice and is not second-guessed.

## Refusal wording

The taken-id refusal no longer says "Mint another id for your division". `divisionIdTakenRefusal` (`arc-team.ts`) names the two real ways: start or move a session into the division with role manager from a manager above its lead, or found a new division under an id no division has. Used by the start and by the move's founding check. Pinned in `arc-teams.real-path.test.ts` and `runtime.team.test.ts`.

## Found on the way

- Fixtures in `arc-team.test.ts`, `teammate-move.test.ts`, `arc-move.test.ts` and `arc-move-rpc.test.ts` were in the pre-17 Nov shape (a manager a member of its starter's division, leading another); they are now `arcTeam` equal to `arcTeamsLed`, the main chat leading nothing.
- `ui/src/components/chat/SessionPlace.tsx` `isArcMainChat` is true only for a session that leads a division with no `arcTeam` and no role. A main chat founded since 17 Nov leads nothing, so it is never "main" there, and `ArcGoAhead` does not show for it. Not touched here; worth a task.

## Not built

The `teammate` tool description is at its character budget, so only its reparent line changed ("its managers and all below them move"); how to add a manager is for the skills (arc-reorg, skills batch 3), not the schema. A split division (lead already moved, co-manager not) is not repaired by reparent, which looks for managers beside the lead's current manager; move them by hand.


A worker start into X by the manager above it (the refusal says to move it); handing live work between two managers of one division (no mechanism, take-over works only from an ended holder); a "main manager" field or a list of a division's managers in the UI.
