# Teams

A team is a named group of agents, each with a role in that team and a note of what it is for there. It draws as an org chart. A team is advisory: nothing is enforced, a team needs no manager, the chart is not a chain of command, and the main agent may be a member. The design is in [private-repo/1p/plans/teams/PLAN.md](https://github.com/example-org/private-repo/blob/main/1p/plans/teams/PLAN.md). This page covers the runtime foundation (the tables, the rules, the gateway methods and the event), the agent tools built on it, and how work is placed and a chat's team is kept. The Teams page is built on the gateway methods.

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

- **Text.** A name of 1 to 80 characters; a role up to 40; a title up to 80; a summary up to 200; a description up to 4,000, counted in characters rather than UTF-16 units. Every field is trimmed. A name, role, title or summary is one line; a description may hold line breaks and tabs. No field holds any other control character (C0, DEL, C1), the Unicode line and paragraph separators, or a bidi embedding, override or isolate (U+202A to U+202E, U+2066 to U+2069). An empty role is the default, `worker`. A member's `position` is a whole number from 0 to 100,000.
- **Members.** At most 50 a team, one row an agent. A new member must be a registered agent (`isRegisteredAgentId`, the same existence authority as the project presence check). A customer-facing agent is refused, which is two facts: an agent in a jail, and an agent whose profile is `public` (as `resolveAgentProfileId` answers it), sandboxed or not. The system agents `engram` and `passthrough` are refused too, and so is an agent whose jail cannot be read at that moment. An agent on a connected instance is allowed. A member need not be in the team's project.
- **Checked on joining only.** A member whose agent later becomes sandboxed or `public` stays a member and can still be changed: a team is advisory, and nothing is swept for it.
- **Reporting lines.** `reportsTo` names another member of the same team or is null. It may not name the member itself, nor close a loop, which a chart cannot draw; the refusal names the loop. Removing a member clears `reportsTo` on everyone who reported to it.

The roster rules run inside the write lock: `changeTeam` in `store.ts` reads the team under `BEGIN IMMEDIATE`, hands it to a pure decision and writes what that returns, so two writes at once cannot each pass a check the other breaks. Every write goes through the 1p.db write slot (`runPlayerOneDbWrite`).

## Teams and projects

`team` is a many-to-many entry of `PROJECT_ENTITY_TYPES`. `runtime/src/teams/project-links.ts` registers its presence check at gateway start, beside the agents' one, so a link to a team that does not exist is refused and a removed team's links are purged at boot. A new team is linked to the projects it names, or to the Default Project, in the same 1p.db transaction that writes the team and its members (`insertTeamRecord` runs `linkNewTeam`, which links through the projects store): a project removed after the request was checked refuses the whole create with `project_not_found`, and nothing is written. Deleting a team removes its links in a second transaction, the projects store's; if that fails, the team is still deleted and announced, and the orphan purge removes the links at the next boot. A team that loses its last link falls back to the Default Project, as every entity does; so does one whose only project is deleted. Project counts carry `team`. Adding a team to a project and removing it are `project.link` and `project.unlink` with `entityType: "team"` (or the agents' `project_membership`), which emit `projects.updated`.

## The gateway methods

`runtime/src/teams/rpc.ts`, spread into the core handler table. `teams.list` and `teams.get` are READ, the rest WRITE, as `project.*` is classified in `runtime/src/gateway/method-scopes.ts`.

| Method | Params | Answer |
|---|---|---|
| `teams.list` | `{ projectId? }` | `{ ok: true, teams }`; with `projectId`, only that project's teams, and each member carries `inProject` |
| `teams.get` | `{ id, projectId? }` | `{ ok: true, team }`; a team not in the named project is refused `team_not_in_project` |
| `teams.create` | `{ id?, name, summary?, description?, projectIds?, members? }` | `{ ok: true, team }`; `id` is the caller's own lower-case UUID, and when a team with it is there already that team is answered and nothing is written, so a resent request makes one team |
| `teams.update` | `{ id, name?, summary?, description? }` | `{ ok: true, team }` |
| `teams.delete` | `{ id }` | `{ ok: true }` |
| `teams.member.set` | `{ teamId, agentId, role?, title?, summary?, description?, reportsTo?, position? }` | `{ ok: true, team }`; adds the member or changes the fields given |
| `teams.member.remove` | `{ teamId, agentId }` | `{ ok: true, team }` |

A team on the wire is `{ id, name, summary, description, createdAt, updatedAt, members, projectIds }`: members ordered by position and then agent id, projects with the Default Project first. A malformed frame (a wrong type, a value past the schema's flood bound, an unknown key, an `id` on `teams.create` that is not a lower-case UUID) is an `INVALID_REQUEST` error frame. Every other refusal is a value, `{ ok: false, code, message }`, with a sentence the caller can act on and, for a text field or a position, `field`: an out-of-range `position` is `team_text_invalid`, and a project id that is only blanks is `project_not_found`, never read as "no project". The codes are in `TeamRefusalCode` (`runtime/src/teams/types.ts`).

## The event

`teams.changed { teamIds }` is broadcast after every write to a team or its members, to every operator connection with the read scope (`runtime/src/gateway/server/teams-events.ts`, guarded in `server-broadcast.ts`). It carries ids only; a page reads `teams.list` or `teams.get` again. A write that changes nothing, and a refusal, send nothing.

## The agent tools

`team_list` and `team_admin` (`runtime/src/agents/tools/teams/`) read and change teams through `read.ts` and `write.ts`, so every write is checked and announced as a gateway write is. Both are deferred tools in every active agent's policy (`TOOLS_TEAMS` and `TOOLS_TEAM_ADMIN`, spread into `TOOLS_ANY_ACTIVE`), loaded on demand or through the toolsets `team-set` and `team-admin-set`, and no sandboxed, `engram` or `passthrough` agent gets either.

- `team_list` answers the teams linked to the chat's project with their members. `team_id` reads one team: one in the chat's project, one the caller is a member of, or, for the main agent, any. `mine: true` lists the caller's teams in every project. Each member says whether its agent is in the project (the chat's, when the team is in it, otherwise each of the team's projects), and one that is not carries a warning naming `project_membership` with entity type agent.
- `team_admin` takes `create`, `update`, `delete`, `set_member` or `remove_member`. `create` makes the team in the chat's project and nowhere else, and refuses a second team of the same name there with `team_name_taken`, giving the first one's id. The main agent changes any team and is the only agent that creates or deletes one; a member whose stored role is `manager`, whatever its case and surrounding space, changes that team. Anyone else is refused with `team_change_not_allowed` and a sentence that names who can (`runtime/src/agents/tools/teams/access.ts`). A refusal from the store reaches the model as the store's own sentence.

## Placing work

`teammate` start with no `agentId` places the work: the agent chosen is started as if it had been named. One service does the choosing for any caller, `placeWork` in `runtime/src/teams/placement/placement.runtime.ts`, loaded only when work is placed.

- **Who is considered** (`scope.ts`): with `team` (an id or a name, case and surrounding space ignored), that team's members; with `among: "team"`, the members of the team this chat works in; with `among: "my_teams"`, the members of every team the caller is in; with `among: "any"`, every agent the caller can start in the project. With neither, the narrowest of the last three that exists. A `team` that names no team in the project is refused with a sentence that says an arc's own team is `arcTeam`. An `among` the chat has nothing for (`team` from a chat in no team, `my_teams` from a caller in no team) is refused with a sentence naming the choices that are left. The caller, an agent a team may not hold (`teams/eligibility.ts`: system, sandboxed and customer-facing agents), an agent on another instance and one the agent-to-agent policy does not let the caller start are never considered; a member whose agent is not in the project is left out and named in the result, with the advice to add it. An agent in two of the caller's teams is considered once, from the first. At most 50 are weighed, and when there were more the result says how many (`uncapped`).
- **What the decision reads** (`decide.ts`): the brief is the call's title, description and message, the message cut at 6,000 characters. A member is read by its role, title and notes in the team; any agent by its profile (role, domain, strengths, description) and its roles in the project's teams.
- **Who decides**: the model is chosen as search ranking's is, by `createHelperModelChooser` under the routing scope `team-placement` (`TEAM_PLACEMENT_ROUTING_SCOPE`, a default rule on the fast pick). A decision model gets one yes-or-no question per candidate through `judge()`; a chat model gets one prompt and answers a probability per candidate as JSON, read by the ranker's reader. The best candidate is chosen at or above its route's floor, `PLACEMENT_MIN_FIT`: 0.5 for a decision model, 0.6 for a chat model, starting values that every placement's log line (`evt: "team-placement"`) lets us tune.
- **No clear fit** (or no one to consider, no model that answered, or an answer that scored no one, which names no closest) starts General, when General is in the project and is not the caller; otherwise nothing is started and the result, `status: "not_placed"`, names the closest. The search never widens by itself: the result names the wider `among`, and after a start that named `team` it says to leave `team` out, since the two never go together.
- **The result** carries `placement`: who was chosen, from which team and as what role, which path decided (`decision model`, `chat model` or `fallback`) and with which model, who came next (or the closest), and a note when it fell back.

A start that names its agent is unchanged, and inside an arc a start that names none is refused before placement (`sessions/arc-team.ts`). A start's own shape (`auto` beside `model`, `effort`, the hand-over, `role`) is checked before placement asks a model.

**When what placement reads fails.** A team is advice, so a start that names its agent never depends on the teams store: if the project's teams cannot be read it starts in no team, with one warning (`evt: "start-team-unread"`). A start to be placed that cannot read whom to consider (the project, its teams, the agents, or the service itself) is refused with a sentence naming `agentId`; once whom to consider is known, a model choice or a model call that fails gives the work to General, with the reason in the note.

### A chat's team

The session record carries `team`, the id of the team the chat works in (`SessionEntry.team`, written by `sessions/session-core-team.ts`, kept across a reset; no column, as `arcTeam` has none). The new session's team is the one the work was placed within, else the one `team` named, else its starter's, so a chat and the helpers it starts stay in their team. Its role is its member's role there, never its title, unless the start named one; inside an arc the role is Arc's, the start's or its position's or worker. The new chat is told its team once, and its role there when that is its member's role (never an arc's role or one the start named), in the guidance that comes with the start's message (the team-chat record's `team`, `buildTeamChatInboundSystemContext`); its standing prompt says nothing of teams. A later message in the same thread replaces that guidance in what the model reads, so the team stays on the record rather than in the model's context.

## When an agent goes

`forgetAgentTeamMemberships(agentId)` (`runtime/src/teams/forget.ts`) removes the agent from every team and clears every `reportsTo` that named it; it is safe to repeat and on empty tables. It is the `team_memberships` step of `removeAgentRecord` (`runtime/src/agents/agent-record/remove.ts`), the one door for what is stored about an agent, so every delete path removes the agent's memberships at once. The boot sweep catches an agent removed some other way, such as by a hand edit.

The boot step `reconcileTeamsAtBoot` (`runtime/src/teams/boot.ts`, run from `gateway/player-one-boot.ts` after provisioning) removes the memberships of every agent that is not registered and is positively gone: its deletion tombstone (`<agentsDir>/<id>/.deleted`) is there, or its directory under the agents dir is absent (`agentRegistrationRemoved`). Team rows are the operator's, so an agent missing from the registration for any other reason keeps them, such as one whose `agent.json` does not parse or validate for a while, which the composed registration skips. The sweep is skipped when the registration cannot be read or holds no agents, so a configuration that has not composed its agents never empties every team, and its `team-orphan-membership-purge` line names the agents it removed. The step then links any team in no project to the Default Project. Each half runs whatever the other did; a failure of either reaches the boot's log, both when both fail.

## Teams from before

Before Teams, teams were kept by hand: the retired `team-management` skill wrote team pages (`team-skill`, `team-<name>-skill`) and a `## Team` block in each member's `AGENTS.md`, and operators kept teams in other ways. The 4.0.25 update note (`runtime/assets/version-updates/2026/4.0.25.md`) asks the main agent to find all of these across every agent and project, changing nothing, then ask the operator once and act only on what the answer clearly agrees to. A team they agree to is built as `team-manage` says under "Bringing an existing team in", and never twice. Before an old page goes, what it says beyond who is on the team (how the team works, its shared rules) is moved into the team's description, and a page whose rules do not fit there is left in place. Every file it changes is first copied into `update-backups/4.0.25/` in its workspace, under the agent's or project's name and the file's own path, so no copy replaces another. It is instructions only: the agent uses its own tools, and no helper ships beside the note ([Update gate](update-gate.md#writing-a-version-update-file)).

## Backups

A full backup and Move by code carry the `teams` and `team_members` rows in the `instance` part (`runtime/src/backup/census.ts`, owner `instance`, as `agent_profiles`). The part dumps and the target's boot inserts the census's tables in census order, one transaction each, so `teams` comes before `team_members`. A single project's export does not carry teams in this version.

They do not carry a team's project links: `project_links` travel only in the manifest's project graph, and the graph leaves `team` out (`isCarriedMembership` in `runtime/src/backup/scope.ts`). The graph's apply touches only the links of the entities it names, so a team's links on the target are left as they are. At the target's boot, a restored team with no link there is linked to the Default Project; a team whose id already has links on the target keeps those links and is not moved to the Default Project. A full restore only reaches such a target through the import path, since a target that holds a team is not fresh.

A target that already holds a team is not fresh: the fresh check (`runtime/src/backup/fresh-check.ts`) reads the teams through the teams store as its `teams` store and names them, so a full restore is refused there rather than merged into them.

Two limits of this version:

- The rows go in with `INSERT OR REPLACE`. A restored team whose id is already on the target replaces it, and the replaced row takes that team's members with it (`ON DELETE CASCADE`) before the backup's members come in. Teams the target already holds under other ids stay beside the restored ones.
- Member rows keep the agent ids they were written with. They do not follow the planner's agent id map, so an agent restored under another id (`targetId` in `runtime/src/backup/planner.ts`) is not a member of its teams on the target, the same as its `agent_profiles` row.

Carrying the links needs the archive's project graph to take a `team` membership in the `instance` scope, the planner to key it to the `instance` part and keep the team's id, and the links to be written after the boot has inserted the team rows, since the graph is applied before the restart and its presence check would find no team then.
