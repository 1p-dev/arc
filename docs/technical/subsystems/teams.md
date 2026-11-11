# Teams

A team is a named group of agents, each with a role in that team and a note of what it is for there. It draws as an org chart. A team is advisory: nothing is enforced, a team needs no manager, the chart is not a chain of command, and the main agent may be a member. The design is in [private-repo/1p/plans/teams/PLAN.md](https://github.com/example-org/private-repo/blob/main/1p/plans/teams/PLAN.md). This page covers the runtime foundation: the tables, the rules, the gateway methods and the event. The agent tools and the page are built on top of it.

The word `team` has older meanings that this subsystem leaves alone: team chat (`runtime/src/agents/team-chat/`, `team_chat_display`), a job's team, an arc's own team (`arcTeam`) and the contact card kind `team`.

## The tables

Both tables are in `1p.db`, schema version 61, created by `ensureTeamsSchema` in `runtime/src/player-one-db/teams-schema.ts`. `runtime/src/teams/store.ts` is the only module that reads or writes them, and `runtime/src/teams/store.one-owner.test.ts` holds the tree to that.

| Table | Holds |
|---|---|
| `teams` | `id` (a UUID), `name`, `summary`, `description`, timestamps |
| `team_members` | one row per agent in a team: `role` (`worker` unless given), `title`, `summary`, `description`, `reports_to`, `position`, timestamps; key `(team_id, agent_id)`, an index on `agent_id`, and `ON DELETE CASCADE` from the team |

`agent_id` is the agent's registered id, lower-cased as `agent_profiles` keys it, and is not a foreign key: registrations live in `<state>/agents/<id>/agent.json`. The schema's CHECKs are the invariants no later image relaxes (a team has a name; a member never reports to itself). The length limits are not CHECKs, because a CHECK can only be changed in SQLite by rebuilding the table.

A team has no project column. Its projects are `project_links` rows with entity type `team`.

## The rules

Checked once where they come in (`validate.ts`, `roster.ts`, `eligibility.ts`):

- **Text.** A name of 1 to 80 characters; a role up to 40; a title up to 80; a summary up to 200; a description up to 4,000, counted in characters rather than UTF-16 units. Every field is trimmed. A name, role, title or summary is one line; a description may hold line breaks and tabs; no other control character is allowed. An empty role is the default, `worker`.
- **Members.** At most 50 a team, one row an agent. A new member must be a registered agent (`isRegisteredAgentId`, the same existence authority as the project presence check). A sandboxed agent and the system agents `engram` and `passthrough` are refused; so is an agent whose jail cannot be read at that moment. An agent on a connected instance is allowed. A member need not be in the team's project.
- **Reporting lines.** `reportsTo` names another member of the same team or is null. It may not name the member itself, nor close a loop, which a chart cannot draw; the refusal names the loop. Removing a member clears `reportsTo` on everyone who reported to it.

The roster rules run inside the write lock: `changeTeam` in `store.ts` reads the team under `BEGIN IMMEDIATE`, hands it to a pure decision and writes what that returns, so two writes at once cannot each pass a check the other breaks. Every write goes through the 1p.db write slot (`runPlayerOneDbWrite`).

## Teams and projects

`team` is a many-to-many entry of `PROJECT_ENTITY_TYPES`. `runtime/src/teams/project-links.ts` registers its presence check at gateway start, beside the agents' one, so a link to a team that does not exist is refused and a removed team's links are purged at boot. A new team is linked to the projects it names, or to the Default Project. Deleting a team removes its links. A team that loses its last link falls back to the Default Project, as every entity does, and project counts carry `team`. Adding a team to a project and removing it are `project.link` and `project.unlink` with `entityType: "team"`, which emit `projects.updated`.

## The gateway methods

`runtime/src/teams/rpc.ts`, spread into the core handler table. `teams.list` and `teams.get` are READ, the rest WRITE, as `project.*` is classified in `runtime/src/gateway/method-scopes.ts`.

| Method | Params | Answer |
|---|---|---|
| `teams.list` | `{ projectId? }` | `{ ok: true, teams }`; with `projectId`, only that project's teams, and each member carries `inProject` |
| `teams.get` | `{ id, projectId? }` | `{ ok: true, team }`; a team not in the named project is refused `team_not_in_project` |
| `teams.create` | `{ name, summary?, description?, projectIds?, members? }` | `{ ok: true, team }` |
| `teams.update` | `{ id, name?, summary?, description? }` | `{ ok: true, team }` |
| `teams.delete` | `{ id }` | `{ ok: true }` |
| `teams.member.set` | `{ teamId, agentId, role?, title?, summary?, description?, reportsTo?, position? }` | `{ ok: true, team }`; adds the member or changes the fields given |
| `teams.member.remove` | `{ teamId, agentId }` | `{ ok: true, team }` |

A team on the wire is `{ id, name, summary, description, createdAt, updatedAt, members, projectIds }`: members ordered by position and then agent id, projects with the Default Project first. A malformed frame (a wrong type, a value past the schema's flood bound, an unknown key) is an `INVALID_REQUEST` error frame. Every other refusal is a value, `{ ok: false, code, message }`, with a sentence the caller can act on and, for a text field, `field`. The codes are in `TeamRefusalCode` (`runtime/src/teams/types.ts`).

## The event

`teams.changed { teamIds }` is broadcast after every write to a team or its members, to every operator connection with the read scope (`runtime/src/gateway/server/teams-events.ts`, guarded in `server-broadcast.ts`). It carries ids only; a page reads `teams.list` or `teams.get` again. A write that changes nothing, and a refusal, send nothing.

## When an agent goes

`forgetAgentTeamMemberships(agentId)` (`runtime/src/teams/forget.ts`) removes the agent from every team and clears every `reportsTo` that named it; it is safe to repeat and on empty tables. Agent deletion calls it through the one door for what is stored about an agent. The boot step `reconcileTeamsAtBoot` (`runtime/src/teams/boot.ts`, run from `gateway/player-one-boot.ts` after provisioning) also removes the memberships of every agent that is no longer registered, and skips that when the registration cannot be read or holds no agents, so a configuration that has not composed its agents never empties every team. It then links any team in no project to the Default Project.

## Backups

A full backup and Move by code carry the `teams` and `team_members` rows in the `instance` part (`runtime/src/backup/census.ts`, owner `instance`, as `agent_profiles`). They do not carry a team's project links: `project_links` travel only in the manifest's project graph, and the graph leaves `team` out (`isCarriedMembership` in `runtime/src/backup/scope.ts`). On the target the boot step files each restored team in the Default Project. A single project's export does not carry teams in this version.
