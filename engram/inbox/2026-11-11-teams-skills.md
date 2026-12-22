# Teams: the skills, and team pages retired (2026-11-11)

Plan: an internal plan, "Skills" and "What goes" (phase 4), and the decision "Three skills carry teams" (`decisions/2026-nov/general.md`). The tools and placement the skills describe: `docs/technical/subsystems/teams.md`, and the inbox notes `2026-11-11-teams-agent-tools.md` and `2026-11-11-teams-placement.md`.

## What the skills say now

- **`nano-team`** (skill-data, in `NANO_BASELINE`, not in `NANO_CODING`): three lines. Player One has teams, a team is a group of agents in a project with a role each; a team is advice and a role binds no one; leave `agentId` off a `teammate` start and the work is placed from your team, and `team-router` has the rest. It says nothing about which team the agent is in: a chat started through a team is told its team and role in its start message. Body about 335 bytes, down from about 1,400.
- **`nano-delegate`**'s Who: leave `agentId` off and the work is placed (this chat's team, else your teams, else any agent you can start; General when nothing fits); name an agent when you know better; read the result's `placement`, which never widens the search by itself. The rest of the skill is unchanged.
- **`team-router`** (skills, searchable): a map. `team_list` for who is on a team, `delegate` for handing work over (its one home), `teammate` start without `agentId` with `team` and `among` for placing work, `team-manage` for building a team, `ui-teams` for the page.
- **`team-manage`** (skills, searchable, `tools: [team_admin, team_list]`): who may change a team (main any, a manager its own, only main creates and deletes), writing each member's role, title, summary and description for placement (all the decision reads about a member), reports-to (drawing only), a member not in the project (`project_membership`, main only), and bringing an existing description of a team into Teams with `team_admin`, leaving the original until the operator says.
- **The team message display note** (`team_chat_display`: a display setting, not the agent's behaviour; keep answering teammates) moved from `nano-team` to `channel-webchat`, under "The agents' messages to each other". `channel-webchat` is force-loaded on every web chat turn (`agents/prompt/skill-injections.ts`), which is where the cards are drawn and where the operator asks. The tool's own description already says the same in short.
- `delegate`'s `agentId` bullet says a start without one is placed. `projects` lists teams among what takes the chat's project and what `project_membership` moves.

## Retiring a searchable skill: team-management

- `team-management` and its `TEMPLATE.md` are deleted. Its name is in `RETIRED_UNIVERSAL` (`runtime/scripts/build-skills-index.mjs`, emitted as `retired` in the index) and the fallback `RETIRED_UNIVERSAL_SKILLS` in `runtime/src/agents/skills/sync.ts`, so the boot prune removes the installed copy from `<config home>/skills/`. A copy left in `skill-data/` from before it moved (2026-11-08) is pruned there by the child check.
- The strip step for stored prompt configs already exists: a name in `DEPRECATED_FORCE_LOADED_SKILLS` or `RETIRED_HINTED_SKILLS` (`runtime/src/agents/prompt-config/config.ts`) is filtered out of what reaches the prompt by `getEffectiveSkillsConfig`, and removed from each `prompt-config.json` on disk by the boot's `reconcilePromptConfigsAtBoot`. `team-management` was added to both. No new code was needed.
- No `RENAMED_SKILLS` entry: that map is for one-to-one successors, and its migration (`2026-09-30-agent-skill-references`) runs once, so an entry would do nothing on an instance that already ran it.

## Re-pointed

`common-router` (the "Team first" line is gone, the teams line goes to `team-router`), `player-one-agents`, `player-one-system`, `things-we-can-do`, and main's `agent-router`, `agent-create`, `agent-create-worker` (its team step has a `## Teams` heading now and adds the member with `team_admin`; no team lines in the new agent's `AGENTS.md`), `forge`, `agent-delete` (the tool removes memberships, so the roster follow-up is gone), `agent-manage-worker`, and `arc-new-team` (an arc's team is `arcTeam`; a team's members, from `team_list`, are what an arc staffs from). The model-choice lines in `delegate`, `models-providers` and `job-coordinator` no longer name "team page" (a team page is a skill, which they still name).

`platform-tests/unit/team-skills.test.ts` holds it: no Markdown in `skills`, `skill-data`, `skills-agent` or `templates` names `team-skill`, `team-<name>-skill`, `team-management`, "team page" or the old roster header; `nano-team` is three lines under 450 bytes; `team-management` is retired on both lists and stripped from a stored config.

## Left in the code (runtime/src, outside the skills round)

- `agent_delete`'s preview (`runtime/src/agents/tools/agent-delete-tool.ts`, `teamNote`) still tells the agent to remove the agent from its team "via the team-management skill". The deletion already removes memberships (`removeAgentRecord`'s `team_memberships` step), so the sentence should go.
- `teammate`'s `model` description and `task_spawn_worker`'s `model` description still name "a team page you are following".
- `NANO_BASELINE`'s comment on `nano-team` (`agents/agent-profiles/layers.ts`) still describes the old rule, and `sessions/team-chat.ts` says the base prompt (`nano-team`) carries the display rule.

## For the update round (phase 5)

- Operators' own team pages are instance-shared skills (`team-skill`, `team-<name>-skill`), untouched by the prune, still loadable and still found by `context_search`. Nothing in the shipped skills points at them now.
- Each internal agent's `AGENTS.md` may carry a `## Team` block naming its pages to load by name, written by the old `team-management`; main's has one too. Those still steer agents to the pages until the update removes them, keeping a copy.
- A page's notes (`save_memory` with `scope: "shared"`) held team-wide routing rules ("always hand invoices to Bob"), and a page could name a model or effort for a role. A team has no field for either: the update has to put them in the member's description or the team's, or ask.
- A page's roster was a table `| Agent | Key | Does |` with a prose preamble; sub-team pages named their manager as "Boss:", and the root page could carry a `## Teams` index of sub-teams. The manager there maps to role `manager`, a sub-team to a team of its own, and "reports to" to `reports_to`.
