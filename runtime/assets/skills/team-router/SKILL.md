---
name: team-router
description: "Router for Arc teams, the named groups of agents with a role each in a project: who is on a team and what each member is for (team_list), handing a piece of work to a teammate (delegate), having the work placed by leaving the agent off a teammate start and choosing who is considered with team or among, building or changing a team and writing its members' roles (team-manage), showing a team to the person in the reply or a tab (team_list show), and the Teams page under Settings (ui-teams). Load when a request is about a team of agents, who works for whom, or which teammate should take some work."
tags: [teams, team, teammates, members, member, roles, role, manager, worker, specialist, org-chart, who-works-for-whom, who-does-what, placement, place-work, placed, among, my-teams, hand-over, router]
metadata:
  player-one:
    emoji: "\U0001F465"
    tools: [team_list]
disable-model-invocation: true
---

# Teams

A team is a named group of agents in a project, each with a role, a title and a note of what it is for there. A member is a manager or a worker by its role, and a team has no reporting lines. It is advice to the system for choosing who does a piece of work, and it binds no one. An agent can be in several teams, with a different role in each. Team chat (the agents' messages to each other) and an arc's divisions (`arcDivision`) are other things.

| You want to | Go to |
|---|---|
| See who is on a team and what each member is for | `team_list`: this project's teams, `team_id` for one, `mine: true` for the teams you are in |
| Show a team to the person, live | `team_list` with `team_id` and `show`: `chat` in your reply, `tab` beside the chat |
| Hand a piece of work to a teammate | `delegate` |
| Have the work placed for you | `teammate` start without `agentId` (below) |
| Build a team, add, change or remove a member, write roles | `team-manage` |
| The Teams page (Settings > Teams), for the operator | `ui-teams` |

## Placing work

`teammate` start without `agentId` lets the decision model choose: it reads the start's title, description and message, and each member's role, title and notes.

- `team`: a team in this project, by id or name. Its members are considered, and the new chat works in it.
- `among`: `team` (this chat's team), `my_teams` (your teams) or `any` (every agent you can start). Left out, the narrowest that exists. It goes with neither `agentId` nor `team`.
- With no clear fit, General takes the work. The search never widens by itself: the result names the wider choice, and you decide.
- The result's `placement` says who was chosen, from which team and as what, who came next, and which members were left out because their agent is not in the project.
- The new chat stays in its team, and so do the helpers it starts.
