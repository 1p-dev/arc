---
name: ui-teams
description: "The Teams page (/manage/teams) and a team's own page under it, with the chart, Members and Projects tabs: named groups of agents, each with a role, drawn as an org chart. Load when the operator asks how to make a team, add or remove a member, set a role, title or who reports to whom, why an agent cannot be added or shows Not in this project, or what a team is for."
tags: [teams, team, org-chart, chart, hierarchy, members, member, members-tab, projects-tab, role, manager, worker, specialist, title, reports-to, who-reports-to-whom, new-team, add-member, remove-member, delete-team, about-this-team, add-to-project, not-in-project, missing, sandboxed, customer-facing, advisory]
parent: ui-manage
metadata:
  player-one:
    emoji: "\U0001F9E9"
disable-model-invocation: true
---

# Teams (/manage/teams)

A team is a named group of agents, each with a role in it, drawn as an org chart. It is advice to the system and never a rule: a team needs no manager, the chart is not a chain of command, a role guides the agent that holds it without binding it, and **Reports to** only decides where a card is drawn. Talk to the operator about "your teams" and who does what in them, not ids.

- **The team** has a **Name**, a one-line **Summary** and a fuller **Description** (the work it takes on and how its members share it).
- **A member** is an agent in the team, with its **Role** (manager, worker and specialist are suggested; any text up to 40 characters is allowed, and a cleared role reads "worker" again), a **Title** (a short name for what it does here, such as "Legal reviewer"), a one-line **Summary**, a fuller **Description** (when to use it) and **Reports to**. These say what the agent is for in this team. What the agent is in general stays on its own page.
- **An agent can be in several teams**, with a different role in each, and the main agent can be a member like any other. Sandboxed agents, customer-facing agents (profile public) and the two system agents, for memory and for relays, cannot be members.
- **A team belongs to projects** the way agents and contact lists do, to one or to several. A member need not be in the team's project: the page warns where one is not, and offers **Add to project**.
- **Other things are also called a team**: the helper chats a job starts (the `ui-jobs` skill) and a chat shared with other installations, a team room (the `ui-sharing` skill). They have their own pages.

## Where things are

| Route | What it is |
|---|---|
| `/manage/teams` | The Teams page: **Manage > Teams** in the sidebar, right after Agents. The teams in the project selected in the sidebar's project row, each drawn as a chart; in **All projects**, or with Projects switched off, every team. |
| `/manage/teams/<teamId>` | A team's own page, on its first tab, labelled with the team's name: the chart, then **About this team**. |
| `/manage/teams/<teamId>/members` | The **Members** tab. |
| `/manage/teams/<teamId>/projects` | The **Projects** tab, present only when Projects is on. |
| `/project/manage/team` | **Resources > Teams** on the Manage Project page: which teams the selected project can use (the `ui-projects` skill). It needs a project selected; in **All projects** the Project pages are not there. |

An unknown tab segment, and `/projects` with Projects off, open the chart. Switching project in the sidebar while on a team's page takes the operator to the Dashboard, since the team may not be in the new project; on the Teams page the list refreshes in place.

## The Teams page

Each team is a section: its name (a link to its page), its summary and member count, its chart, and **Open**, **Add member** and a **...** menu with **Open** and **Delete team**. A right-click on the name opens the same menu. **Explain more** beside the title asks this panel about teams.

**New team** (top right) asks for a **Name** and a one-line **Summary**, then **Create team**. The team is made in the project on screen (the Default Project when Projects is off) and opens on its Members tab, where its agents are added. In **All projects** the button is disabled with "Choose a project to create one", so a project has to be picked first. A refusal keeps what was typed and says why under the fields, marking the field it names.

**Delete team** asks first: it deletes the team and what it says each member is for. The agents stay, with their chats and files, and so do any other teams they are in. It cannot be undone.

When the selected project has no teams but others do, the page says "No teams in this project" and offers **Add...** (the project's Teams section, to add an existing team) and **Switch to Default Project**. With no teams anywhere it says "No teams yet" and offers **New team**, except in All projects, where a project is chosen first.

## A team's page

A team's page has **Back to Teams**, then tabs (the team's name, **Members** with a count, and **Projects** when Projects is on) and a **Team actions** menu holding **Delete team**, after which the page returns to the list.

The first tab is the chart, then **About this team**: **Name**, **Summary** and **Description** (up to 4,000 characters), edited in place.

Two notes can sit above a tab's content. "This team is not in <project>, so its members are shown without the project's warnings" appears when the team is open under a project it is not in (a link from elsewhere, or the project just unticked on the Projects tab); the Projects tab is where to add it back. "This team has been deleted. What is shown here is how it was." appears when it is deleted while open. A team already on screen stays on screen through a failed refresh or a dropped connection; "Could not open this team" appears only when it never loaded.

## Reading the chart

Each member is a picture card: the agent's picture (a link to its page) with its name, a chip with its role (manager, worker and specialist capitalised, any other text as typed) and its title. Members who report to no one sit on the top row and every other member sits under the one it reports to. On a phone the same tree is indented rows. The chart follows the order members were added, and the page has no way to reorder them.

A right-click on a card offers **Open agent**, **Edit member** (the Members tab) and **Add to project** when it applies.

A card can say:

- **Not in <project>** with **Add to project**: the agent is not in the project on screen. The member stays and nothing breaks; the warning advises adding the agent so it can take work there. **Add to project** does what the Manage Project page's Agents panel does, bringing the agent's main Memory Space and its own Workspace with it, and a sandboxed agent first asks **Confirm this project change**.
- **Missing** with "This agent no longer exists.": the agent's files are gone without it being deleted (deleting an agent takes it out of its teams at once). Remove it with the cross on the Members tab; the runtime also drops such members the next time it starts.
- A neutral card while the agents are still loading, never Missing.

The Not in warnings follow the project selected in the sidebar, so switching project changes which members carry one. With **All projects** or Projects off there is nothing to compare against, so none show.

## The Members tab

**Add member** opens the agent picker (searchable) and adds the chosen agent at once, as a worker, last in the list. There is no Save. The picker leaves out agents already in the team, sandboxed agents and the memory and relay system agents. A customer-facing agent that is not sandboxed is offered but refused, and the reason appears as a message on screen. When Add member cannot be used, the reason is written under it: "A team holds at most 50 members.", "Every agent that can join is already in this team.", "Loading the agents…" or "The agents could not be loaded. Reload the page to try again."

Each member has a card with:

- **The cross** (remove from the team). It asks first: what the agent is for in this team goes with it, anyone who reports to it then reports to no one, and the agent itself stays. Focus moves to the member now in its place, or to Add member.
- **Role** (suggests manager, worker, specialist; any text), **Title**, **Summary** and **Description**.
- **Reports to**: **No one**, or another member. The picker leaves out the member itself and everyone below it in the chart, since either would close a loop, and the runtime refuses a loop with a sentence saying so.

## The Projects tab

Every project is a tick, and a team can be in several. A tick applies at once. The heading reads "Projects where team 'X' appears", and unticking its last project moves the team to the Default Project. A long list has a search box and an **All / Assigned / Not assigned** filter.

## How fields save

Every text field applies when the person leaves it (Enter does the same; in a Description, Ctrl or Cmd with Enter) and Escape puts back the saved value. A field that was only focused and left writes nothing. A refusal keeps what was typed, marks the field and shows the runtime's sentence under it. Text typed while a save is on its way is kept and saved the next time the field is left. The field then shows what was stored, which can differ from what was typed: a cleared role reads "worker".

Fields stop taking text at the limit: name 80 characters, role 40, title 80, summary 200, description 4,000 (team and member alike), and at most 50 members in a team.

The page updates live when a team changes, so a change made elsewhere appears without a reload; a field being typed in keeps its text.

## What people ask

- **"How do I add someone?"** On the team's Members tab (or **Add member** on the Teams page), choose the agent. It joins as a worker; then set its role, title and who it reports to. A new team opens on that tab.
- **"Why can't I add this agent?"** The picker does not offer an agent that is already a member, a sandboxed agent, or the memory and relay system agents. A customer-facing agent (profile public) is offered and refused: it serves the public, not team mates. If Add member itself is greyed out, the sentence under it says why.
- **"What does Reports to do?"** It draws the member under the one it names, and that is all: no one is made a manager, and nothing about what either agent may do changes. Leaving it at **No one** puts the member on the top row. Removing the member someone reports to moves those members to the top row.
- **"Why does it say Not in this project?"** The member's agent is not in the project selected in the sidebar. Nothing is blocked; **Add to project** puts it there, and switching to a project the agent is in clears the warning.
- **"Does the manager run the team?"** No. A role is a hint, not an instruction: it says what the member is for, and nothing makes the agent or anyone else follow it. A team needs no manager.
- **"I cannot find my team."** The list follows the selected project: look under **All projects**, or on the team's Projects tab to see which projects it is in. The Manage Project page's Teams section adds an existing team to the selected project.
- **"What happens to the agents if I delete a team?"** Nothing: they stay with their chats and files, and keep any other team they are in.

## What the assistant can do here today

Explain the page, and make the change when the operator asks for it; the page updates live.

- `team_list` reads the teams in this chat's project with their members, one team by `team_id`, or the teams you are in (`mine`).
- `team_admin` makes a team (`create`, in this chat's project), changes it (`update`), deletes it (`delete`), and adds or changes a member (`set_member`: role, title, summary, description, who it reports to) or takes one out (`remove_member`). The main agent changes any team and is the only one that creates or deletes; another agent changes only a team in which its role is manager.
- `project_membership` (entity type `team`) lists, adds, removes or sets the projects a team is in. Pass the project explicitly when acting for the one selected in the sidebar. To add a member's agent to a project, use it with entity type `agent`.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Agents](/agents)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Agents -- `/agents`
- Manage Project: Teams, with a project selected -- `/project/manage/team`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `ui-projects` skill -- the Manage Project page, including its Teams section.
- The `projects` skill -- what a project is and how membership works.

Coverage is full: the assistant reads and changes teams with `team_list` and `team_admin`, and a team's projects with `project_membership`.
