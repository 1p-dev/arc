# The ui-teams page skill: what it says, where Teams is listed, and what the tools round changes

**Date:** 2026-11-11. The page-skills lane of the Teams plan (an internal plan, "Skills": `ui-teams` is "the page, for the assistant on it"). The page is described in [teams-page](2026-11-11-teams-page.md); the reference is `docs/technical/subsystems/teams.md`.

## What shipped

- **`ui-teams`** (`runtime/assets/skill-data/ui-teams/SKILL.md`), a child of `ui-manage`. It says what a team is on the page (advisory: no manager required, the chart is not a chain of command, a role guides and does not bind, **Reports to** only decides where a card is drawn, a member need not be in the team's project), the routes, the Teams page, a team's page and its three tabs, how the chart reads, how fields save, the limits, and the questions people ask: how to add someone, why an agent cannot be added, what Reports to does, why a card says Not in this project or Missing.
- **Teams is listed after Agents** in the `ui-manage` router, the `ui-assistant-sitemap` skill (a row, and the Manage row's list), `web-ui-pages` (the three Teams routes and `/project/manage/team`), `ui-layout` (the Manage group), `player-one-ui` (the Manage table and the "Other pages" table), and `ui-projects` (its Resources bullet and the `project_membership` entity list, which already took `team`).
- **`ui/src/pages/teams/teams-assist.ts`** names `ui-teams` on the four team definitions (the Teams page and the chart, Members and Projects tabs). The Project page's Teams section already named `ui-projects`.
- **`platform-tests/unit/ui-teams-skill.test.ts`** holds the skill to the runtime's `TEAM_LIMITS`, to the page's routes and tabs, to the four definitions naming the skill, and to the directories that list Teams.

## Coverage, and the rule

`building-page-assistant` ("Be honest about coverage"): `info` is "you can explain the surface but nothing actionable is wired"; `partial` is for a surface where part is the agent's to do and `notes` says what is not. No agent tool reads or changes a team yet (the teams tools are a later round), so the Teams page and a team's chart and Members tabs stay `info` with the skill now named. A team's Projects tab is `partial`: the `project_membership` tool already takes `entity_type` `team` (list, add, remove, set), which is what the Project page's Teams section already claims at `partial`. The definition's own comment and notes say which tab is which, so the tools round has one place to raise them.

## What to change when the teams tools land

- `ui-teams`: the section "What the assistant can do here today" (it says there is no tool and that agents do not yet use a team to choose who takes work), the closing coverage sentence, and the teams tool names, which the skill does not carry today.
- `teams-assist.ts`: `INFO_NOTE`, `PROJECTS_NOTE` and the levels; the building-page-assistant rule is `partial` where a step stays the operator's.
- The `ui-assistant-sitemap` Teams row says `info`; raise it with the definitions.
- `project_membership`'s description lists agents, jobs, flows, scheduled tasks and contact lists but not teams, though its `entity_type` enum has `team`; the tools round may want the description to say so.

## What the page notes got wrong, found by reading the code

- The compiled page notes said every Teams definition is `info` and names no skill. `project-resources-teams` is `partial` and names `ui-projects`.
- They said a refusal that names a field marks the field and any other refusal shows its sentence under the fields. In New team the sentence is under the fields for every refusal; the named field is also marked invalid and described by it.
- The Teams page's own lead line says "Agents read it to decide who should take a piece of work". Nothing in the runtime outside `teams/` reads a team yet (placing work is phase 3 of the plan), so the skill says agents do not yet use a team that way. The on-screen line is the plan's intent, not today's behaviour.

## Traps

- **"Team" is overloaded.** A job's team (a coordinator and its helper chats), a team room (a chat shared with other installations), team chat (agents' messages) and Arc's teams are other things. The skill names the first two and points at `ui-jobs` and `ui-sharing`; it names no team skill (`team-management`, `delegate`) because a later round rewrites those.
- **A deleted agent stays a member until the next start.** Agent deletion does not call `forgetAgentTeamMemberships` yet (`teams/boot.ts` says so); the boot sweep removes the memberships. Until then the card reads Missing and the cross on the Members tab removes it.
- **Switching project on a team's page opens the Dashboard** (`shouldOpenProjectDashboardAfterSwitch` treats `/manage/teams/<id>` as an entity detail); on the list the page refreshes in place.
- **A skill change has no import graph.** The guard tests that read skills from disk have to be named in a scoped run: the shipped front-matter, description and emoji tests, `skill-search-facts`, `bundled-skills-parent`, and in `platform-tests` the ones that read the sitemap, the page directory and the interface tour (`nano-common-router`, `a2a-sharing-skill`, `team-chat-display-skills`, `skill-config-write-examples`). `backup-skills.test.ts` also reads the sitemap, `web-ui-pages` and `player-one-ui`.
- **`skills-index.json` is gitignored**, so a new child skill needs no tracked index change; the index builder is the validator.

## Curation follow-up

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation. Obvious nodes: [teams-page](2026-11-11-teams-page.md), [teams-joining-lane](2026-11-11-teams-joining-lane.md), `engram/concepts/workflows/skill-and-tool-surface-management.md`, and `docs/technical/subsystems/teams.md`.
