---
name: nano-team
description: "Teams in brief: a team is agents with a role each in a project, a role guides and binds no one, a teammate start that names no agent places the work, and team-router has the rest."
metadata:
  player-one:
    emoji: "\U0001F465"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Force-loaded for every agent but a coding one (NANO_BASELINE; NANO_CODING leaves it out). Three lines, held there by team-skills.test.ts (private-repo 1p/plans/teams/PLAN.md, "Skills"). Teams live in Player One's database (team_list, team_admin); a chat started through a team is told its team and role in its start message, so nothing here says which team this agent is in. The team message display note lives in channel-webchat, where the cards are drawn.
---

# Teams

- Player One has teams: a team is a group of agents in a project, each with a role there, such as manager, worker or specialist.
- A team is advice to the system: a role guides the agent that holds it and binds no one.
- Outside an arc, leave `agentId` off a `teammate` start and the work is placed from your team; `team-router` has the rest.
