---
name: team-manage
description: "Building and keeping a team of agents with team_admin: making a team in this project, duplicating one (the same agents, no link back), adding, changing or removing members, writing each member's role, title, summary and description so that work is placed well, managers and workers, showing the team to the person while it is built (team_list show), a member whose agent is not in the project and how to add it, and who may change a team (the main agent any, a manager its own, only the main agent creates or deletes). Also bringing a team described somewhere else, such as a page of prose in a skill or a list in an agent's instruction file, into Teams. Reading who is on a team is team_list; the Teams page is ui-teams."
tags: [teams, team, make-team, new-team, set-up-team, duplicate-team, copy-team, clone-team, add-member, remove-member, change-member, members, role, roles, manager, worker, specialist, title, summary, show-team, team-view, import-team, existing-team]
metadata:
  player-one:
    emoji: "\U0001F465"
    tools: [team_admin, team_list]
disable-model-invocation: true
---

# Building and keeping a team

A team is advice to the system for choosing who does a piece of work, so build it to be read that way. `team_admin` makes and changes teams (`create`, `duplicate`, `update`, `delete`, `set_member`, `remove_member`), and `team_list` reads them back. The operator does the same on the Teams page (`ui-teams`).

## Who may change a team

- The main agent changes any team, and only the main agent creates or deletes one.
- A member whose role in a team is manager changes that team: its name and notes, and its members, its own row included.
- The main agent, and a team's manager, duplicate it.
- Anyone else is refused with a sentence that names who can. Ask one of them, or the operator.

`create` makes the team in this chat's project. The main agent adds it to other projects with `project_membership` (entity type `team`).

## Duplicating a team

`duplicate` (`team_id`, `name`) makes a new team from one: the same agents as members, in the same roles, titles and notes, in the same projects. It copies the team's shape and none of its work, and keeps no link back, so a change to the copy (a member added, a role or a note changed) leaves the original as it was, and the other way round. Use it when another division or group needs the same team to adjust on its own. The members are the same agents, not new ones, so each keeps learning its job across both teams. A name a team in those projects already has is refused: give the copy its own, such as the division's.

## Writing a member

When work is placed (`teammate` start without an agent), the decision model reads only each member's role, title, summary and description in the team. Write them for that reader:

- **Role**: manager, worker or specialist, or any other short word for the part it plays; worker when left out. A member whose role is manager is a manager and every other is a worker, which is how the team is drawn: managers above a line, workers below it, grouped by role. A role guides the agent; manager also lets it change this team. A team has no reporting lines: who leads whom belongs to an arc's divisions, which draw on teams for their roles.
- **Title**: a short name for what it does here, such as "Legal reviewer".
- **Summary**: one line on what it is for in this team.
- **Description**: markdown on its role in the team: what it does here, what it owns, when to give it work, and when another member is the better choice, in the words a brief would use.

A team's description is markdown on its remit: what the team is for and what work belongs to it. A member's describes its role in the team. Agents read both when choosing who does the work. The Teams page does not show them, and the operator edits them as notes for agents.

Say what the agent is for in this team. What it is in general stays on the agent, and placement reads that too when it looks beyond the team.

## Showing the team as you build it

`team_list` with `team_id` and `show` draws the team for the person, live: it redraws as members are added or changed. Building a team with the person in the web chat, open it in a tab (`show: "tab"`) once it is made, then carry on with `set_member`, so they watch it fill in and can say what to change. `show: "chat"` draws it under the call, for a team you are talking about. On another channel nothing is drawn: put the team in words.

## A member not in the project

A member need not be in the team's project. `team_list` and `team_admin` say when one is not, and placement leaves it out until it is. The main agent adds it with `project_membership` (action add, entity type `agent`); any other agent asks the main agent or the operator.

## Bringing an existing team in

An operator may have described a team before Teams existed: a page of prose in a skill, a list in an agent's instruction file, notes or a document. Read it and write it with `team_admin`: a team for each group it describes, a member for each agent in it, with the role, title and notes the text gives. Ask one question about what it leaves unclear, and add no one it does not name. If it covered every project, add the team to each of them. Leave the original as it is until the operator says what to do with it.

Sandboxed, customer-facing and system agents cannot be members.

Never add the system agents, `flowdown-compiler` (the Flowdown compiler) and `coordinator`, to a team: they are system agents, not team members.
