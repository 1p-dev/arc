---
name: ui-teams
description: "The Teams page (/manage/teams), a list of teams, and a team's own page under it: its members as rows beside the team view, which draws the team as its managers above a dividing line and its workers stacked in groups by role, edited in sheets with Save, and its Projects tab; and the same view live in a tab beside the chat and under a team the agent shows in the chat. Named groups of agents, each with a role and no reporting lines. Load when the operator asks how to make or duplicate a team, add or remove a member, set a role or title, what the managers and workers picture is, why an agent cannot be added or shows Not in a project, how to add a team's agents to a project, how to see a team in a tab or in the chat, or what a team is for."
tags: [teams, team, list, team-view, managers, workers, groups, stack, dividing-line, team-tab, tab, chat, show, grow, members, member, projects-tab, role, manager, worker, specialist, other-role, title, no-reporting-lines, new-team, duplicate-team, copy-team, edit-team, add-member, edit-member, remove-member, delete-team, sheet, save, cancel, add-to-project, add-agents-to-project, not-in-project, missing, sandboxed, customer-facing, advisory]
parent: ui-manage
metadata:
  player-one:
    emoji: "\U0001F9E9"
disable-model-invocation: true
---

# Teams (/manage/teams)

A team is a named group of agents, each with a role in it. It is advice to the system and never a rule: a team needs no manager, a team has no reporting lines and is no chain of command, and a role guides the agent that holds it without binding it. A member is a **manager** when its role is Manager (in any case) and a **worker** when it is anything else. Talk to the operator about "your teams" and who does what in them, not ids.

- **The team** has a **Name**, a one-line **Summary** and a fuller **Description**: markdown on the team's remit, what it is for and what work belongs to it. Agents read it when choosing who does the work, so the page does not show it: it is edited in the team sheet as **Notes for agents (markdown)**.
- **A member** is an agent in the team, with its **Role** (Manager, Worker, Specialist, or Other with any text up to 40 characters), a **Title** (a short name for what it does here, such as "Legal reviewer"), a one-line **Summary** and a fuller **Description** (markdown on its role in the team: what it does here, what it owns, when to give it work; agents read it when choosing who does the work, and it is edited in its sheet and not shown on its row). These say what the agent is for in this team. What the agent is in general stays on its own page.
- **An agent can be in several teams**, with a different role in each, and the main agent can be a member like any other. Sandboxed agents, customer-facing agents (profile public) and the system agents (memory, relays, the Flowdown compiler and the coordinator) cannot be members.
- **A team belongs to projects** the way agents and contact lists do, to one or to several. Putting a team in a project does not put its members' agents there: the team's page names the members outside the selected project and adds them with one press.
- **An arc's divisions are not these teams.** An arc (the `arc-router` skill) is split into divisions, one for each part of its work, a site or an event, and the arc's own agents found and close them; the Teams page has no division and nothing here makes one. A division shows in the chat, not on this page: the Division row in a chat's hover card (the `player-one-ui` skill).
- **Other things are also called a team**: the helper chats a job starts (the `ui-jobs` skill) and a chat shared with other installations, a team room (the `ui-sharing` skill). They have their own pages.

## Where things are

| Route | What it is |
|---|---|
| `/manage/teams` | The Teams page: **Settings > Teams**, right after Agents. One row a team, for the selected project; in **All projects**, or with Projects switched off, every team. |
| `/manage/teams/<teamId>` | A team's own page, on its first tab, labelled with the team's name: the team, then its members and the team view. |
| `/manage/teams/<teamId>/projects` | The **Projects** tab, present only when Projects is on. |
| `/project/manage/team` | **Resources > Teams** on the Manage Project page: which teams the selected project can use (the `ui-projects` skill). It needs a project selected; in **All projects** the Project pages are not there. |

An unknown tab segment, `/members` (where the members used to have a tab of their own, so old links still work) and `/projects` with Projects off open the first tab. On a computer, picking a project on the ribbon opens its chats. On a phone or in Compact Sidebar, switching project on a team's page takes the operator to the Dashboard, since the team may not be in the new project, and on the Teams page the list refreshes in place.

## The Teams page

One row a team: its name, its summary, up to five member faces with "+N", the member count, and a **...** menu with **Open**, **Duplicate team…** and **Delete team** (a right-click on the row opens the same menu). Pressing the row opens the team. A row carries a warning when it applies: "2 not in Alpha Project" when members' agents are not in the selected project, "1 missing" when an agent no longer exists. In **All projects** a row names the team's projects instead, and nothing is checked. **Explain more** beside the title asks this panel about teams.

**New team** (top right) opens the team sheet (below); the team is made in the project on screen (the Default Project when Projects is off), and the sheet says so: "It will be in Alpha Project." **Create team** makes it and opens its page. In **All projects** the button is disabled with "Choose a project to create one", so a project has to be picked first.

**Duplicate team…**, in a row's menu and in a team's **Team actions** menu, opens a sheet with one field, the copy's **Name**, suggested as "Research copy" ("Research copy 2" when a team in its projects has that name, and so on). **Duplicate** makes a new team with the same agents as members, in the same roles, titles and notes, in the same projects, and opens its page. The copy keeps no link to the original: changing a member or a role in one leaves the other as it is. A name a team in those projects already has is refused, with the reason under the field. In **All projects** it is greyed out with "Choose a project to create one", as New team is.

**Delete team** asks first: it deletes the team and what it says each member is for. The agents stay, with their chats and files, and so do any other teams they are in. It cannot be undone.

When the selected project has no teams but others do, the page says "No teams in this project" and offers **New team** (the same sheet, making the team in this project) and **Add existing...**. Add existing opens a sheet over the page listing every team in every project, each with its projects on the same line, and a search box: tick one or more and **Add team** puts them in the selected project, which stays selected. A team already in it reads "In this project" and has no tick. Agents, Memories, Jobs and Workspaces have the same list on their own empty states. With no teams anywhere it says "No teams yet" and offers **New team**, except in All projects, where a project is chosen first.

## A team's page

A team's page has **Back to Teams**, then two tabs (the team's name, and **Projects** when Projects is on) and a **Team actions** menu holding **Duplicate team…** and **Delete team**; after a delete the page returns to the list.

The first tab, top to bottom:

1. The team's name and summary, with **Edit team**, and under the summary one muted line: "Member of 2 projects. Change" ("Member of 1 project.", or "Not in any project." when it is in none). Pointing at the line shows the projects' names, and **Change** opens the Projects tab. With Projects off there is no line. The team's description is not shown.
2. **Members**: a count, **Add member**, the project notice when it applies, then one row a member.
3. **The team view**: a small panel with no heading, beside the members on a wide screen (from 1280 px), under them on a narrower one.

Two notes can sit on the first tab. "This team is not in <project>, so its members are not checked against it." appears when the team is open under a project it is not in (a link from elsewhere, or the project just unticked on the Projects tab), with a **Projects** button to put it back. "This team has been deleted. What is shown here is how it was." appears when it is deleted while open. A team already on screen stays on screen through a failed refresh or a dropped connection; "Could not open this team" appears only when it never loaded.

## The members

A member's row shows its face, its name, its role as a chip (Manager, Worker and Specialist capitalised, any other role as typed), then its title and summary. Pressing the row opens the member's sheet. Its **...** menu, and a right-click, hold **Edit member**, **Open agent**, **Add to <project>** when it applies, and **Remove from team**. Rows are in the order members were added, and the page has no way to reorder them.

A row can also say:

- **Not in <project>** with **Add**: the agent is not in the project selected in the sidebar. **Add** adds that one agent.
- **Missing** with "This agent no longer exists.": the agent's files are gone without it being deleted (deleting an agent takes it out of its teams at once). Remove it with the row's menu or the sheet's **Remove from team**; the runtime also drops such members the next time it starts.
- Nothing about the project, and no Missing, while the agents are still loading.

**Add member** opens the member sheet with an **Agent** field, the searchable agent picker. It leaves out agents already in the team, sandboxed agents and the system agents. A customer-facing agent that is not sandboxed is offered but refused, and the sheet shows the reason. When Add member cannot be used, the reason is written under it: "A team holds at most 50 members.", "Every agent that can join is already in this team.", "Loading the agents…" or "The agents could not be loaded. Reload the page to try again."

**Removing a member** asks first, from the row's menu or the sheet's foot: what the agent is for in this team goes with it, and the agent itself stays. Focus moves to the member now in its place, or to Add member.

## The team view

The team view is the team's picture, and the same one is drawn on the page, in a tab beside the chat and in the chat itself (below). It has two parts, split by a dividing line:

- **The managers** stand above the line, one small tile each: a face, the name and the title (the role, when the member has no title).
- **The workers** stand below it, labelled **Workers** on the line, in **groups by role**: Worker first, then Specialist, then any other role in alphabetical order. A group of several is a stack of overlapping faces with the role's name and the count under it ("Worker 12"); pressing it, or Enter or Space, opens the group to its members in a tray, and pressing it again closes it. A group of one has nothing to open and shows the member itself. A team of fifty fits the panel without scrolling, because a group is one tile until it is opened. A role that is empty counts as Worker.
- **A team with no manager** shows only its workers, with no line and no remark: a team needs no manager.

Every role except Manager is a worker, and a role is grouped as it is written (Worker, Specialist, or another role as typed). A member's popup, after a short rest on its tile or on a keyboard focus, says its whole name, its title and its role, one popup at a time. A member whose agent is not in the selected project wears a small warning mark, and one whose agent no longer exists keeps its place with "Missing". On the page, pressing a member opens the same sheet its row opens; in a tab and in the chat the view is read only and a press shows the popup. A team too big for the panel, such as many open groups, scrolls inside it with the overlay scrollbar.

A member added while the view is open grows in, and one removed leaves, so a team the assistant is building grows in front of the operator (nothing animates when it is first drawn, and nothing under reduced motion).

### In a tab beside the chat, and in the chat

- **A team tab** (the tab kind `team`) shows the live team view, read only, with the team's summary and a link, **Open the team's page**. The assistant opens one with `team_list` and `show: "tab"`, and the operator opens one from **Open in a tab** on a team shown in the chat. It redraws on every change to the team. A team that no longer exists says "This team no longer exists." in one line.
- **A team in the chat**: when the assistant calls `team_list` with a team and `show: "chat"`, the team view is drawn under that call, compact, on a card with the team's name and member count, **Open in a tab** (or **Show tab** when the team is already open in one) and a link to the team's page. It stays live. A call that is still running or was refused draws nothing extra. A turn on a channel (not the web chat) cannot draw it, and gets the team in words.

## The org chart

The chart of who reports to whom is gone from teams, which have no reporting lines. The org chart is a component of its own now, a tree of nodes with pan and zoom, the name popups and **Full page**; no page of the web UI shows it, and apps can load it (the `arc-apps` skill). Live arc's Organization page no longer uses it: it draws the arc as a diagram of its divisions. It is dragged by the space between its nodes to bring things into view, and the wheel zooms it at the cursor (a pinch does too, and **+**, **−** and **fit** sit in its corner). Drawn inside a page that scrolls, such as a chat reply, only ctrl or cmd and the wheel zooms it, so a plain wheel or a finger still scrolls the page. Each node is a face over a name and a line under it (a role, an age): the name wraps to three lines and the line to two rather than being cut, and a face never touches the edge of the group it sits in. A division wears a division mark, not a letter; a group of left-out nodes (an arc's "69 more chats") shows its count in a dashed circle and opens in place when pressed, and its **Show fewer** points up; a few letters on a face's corner tell apart nodes that share one face. Many nodes under one sit in a tray as many across as the chart's box suits: wide rows on a page, fewer in a side panel. Opened fitted, the chart never starts smaller than a size where a name reads; what does not fit is reached by dragging, and **fit** in the corner shows the whole chart however small. In a narrow panel the chart is indented lines, each name wrapping to two lines with its role and age beneath. A node is the click, with a hover tone and a keyboard ring; there is no separate Open button.

## Editing: the two sheets

Text is changed in a sheet and written with a button; who is in the team, and in a project, changes at once.

- **The team sheet**, from **New team** or **Edit team**: **Name**, **Summary** and **Notes for agents (markdown)**, the team's description. The button reads **Create team** or **Save**.
- **The member sheet**, from **Add member**, a row or the team view: adding, the **Agent** first; editing, the agent's face and an **Open agent** link. Then **Role**, **Title**, **Summary** and **Notes for agents (markdown)**, the member's description. Editing, **Remove from team** sits at the left of the foot. The button reads **Add member** or **Save**.

**Notes for agents (markdown)** says under its label what the text is: "The team's remit, read by agents choosing who does the work." in the team sheet and "This agent's role in the team, read by agents choosing who does the work." in the member sheet. **Markdown** and **Preview** beside the label switch between the text as written and how it reads.

**Role** is four words, always all on screen whatever the member's role is now: **Manager**, **Worker**, **Specialist** and **Other**. One press chooses one, so a worker becomes a manager in one press. **Other** shows a field for any other word, stored as typed; while it is empty the sheet says "Give the role a name, or choose one above." and cannot be saved. A new member starts as a Worker. A role stored as one of the three in another case, "Manager" say, reads as that word and is left as it is unless it is changed. A member whose role is manager may change the team with the assistant's tools; otherwise a role only guides.

**Save** is off until something has changed (and, adding, until an agent is chosen); it writes only what changed, in one go. When it is done the sheet closes and the page shows the change. **Cancel**, the cross and Escape close the sheet and write nothing; a press outside does not close a sheet holding unsaved text. There is no undo after Save: open the sheet and change it back. A refusal keeps the sheet open with everything typed and shows the runtime's sentence, under the field it names, or above the buttons when it names none (an agent that cannot be a member, a team that has gone); Save can be pressed again. While a sheet is open the page still updates live and the sheet keeps what was typed. If the member being edited leaves the team meanwhile, the sheet closes and says so.

Fields stop taking text at the limit: name 80 characters, role 40, title 80, summary 200, description 4,000 (team and member alike), and at most 50 members in a team.

## Projects, and the members' agents

Two facts, kept apart:

1. **The team's projects**: counted in the line under the team's summary and changed on the Projects tab.
2. **Whether each member's agent is in the project** selected in the sidebar. Only the selected project is checked, by name: "6 of 6 in Alpha Project", "4 of 6 in Alpha Project".

When members' agents are not in it, one notice above the rows says who, why it matters and what adding brings: "Helper and Legal are not in Alpha Project, so Arc won't pick them for work handed off there. Adding an agent brings its main Memory Space and its own Workspace." More than three are counted, not named. Its button adds them all in one go: **Add Helper to Alpha Project**, **Add both to Alpha Project** or **Add 3 agents to Alpha Project**. The row's **Add**, and its menu, add one. Adding does what the Manage Project page's Agents panel does, and a sandboxed agent first asks **Confirm this project change**. It is undone where an agent's projects are always changed: the agent's Projects tab, or the Manage Project page's Agents panel.

In **All projects** nothing is checked: the count reads "6 members" and the page says "Select a project in the sidebar to see which members are in it." With Projects off there is no projects line, no Projects tab and no checks.

## The Projects tab

Every project is a tick, and a team can be in several. A tick applies at once. The heading reads "Projects this team works in", with "Tick a project to make the team available there. Its members' agents are added to a project separately." Unticking its last project moves the team to the Default Project. A long list has a search box and an **All / Assigned / Not assigned** filter.

The page updates live when a team changes, so a change made elsewhere appears without a reload.

## What people ask

- **"How do I add someone?"** On the team's page, **Add member**: choose the agent, set its role and title, then **Add member**. A new team opens on its page, ready for that.
- **"How do I change a role?"** Press the member's row, choose the word under **Role**, then **Save**.
- **"Why can't I add this agent?"** The picker does not offer an agent that is already a member, a sandboxed agent, or a system agent (memory, relays, the Flowdown compiler, the coordinator). A customer-facing agent (profile public) is offered and refused: it serves the public, not team mates. If Add member itself is greyed out, the sentence under it says why.
- **"Where is the team's description?"** In **Edit team**, as **Notes for agents (markdown)**. It is markdown on the team's remit, what it is for and what work belongs to it, and agents read it when choosing who does the work, so the page does not show it. A member's is in its sheet the same way, and describes the agent's role in the team.
- **"Who does a member report to?"** No one: a team has no reporting lines. A member is a manager when its role is Manager and a worker for any other role, and the team view shows that split. Any structure belongs to an arc's divisions, which draw on teams.
- **"How do I see my team as a picture?"** The team's page shows the team view beside the members. To see it while chatting, ask the assistant to show the team in the chat, or in a tab beside it.
- **"Why does it say Not in Alpha Project?"** The member's agent is not in the project selected in the sidebar, so Arc won't pick it for work handed off there. Nothing is blocked; **Add** puts the agent there, and the notice adds every such agent at once.
- **"I added the team to a project; why are its agents not there?"** Putting a team in a project does not add its agents, because adding an agent brings its Memory Space and Workspace with it. Select that project, open the team and use the notice's button.
- **"Does the manager run the team?"** No. A role is a hint, not an instruction: it says what the member is for, and nothing makes the agent or anyone else follow it. A team needs no manager.
- **"I cannot find my team."** The list follows the selected project: look under **All projects**, or on the team's Projects tab to see which projects it is in. The Manage Project page's Teams section, or **Add existing...** on a project with no teams, adds an existing team to the selected project.
- **"How do I copy a team?"** **Duplicate team…** in the team's **Team actions** menu, or in its row's menu on the Teams page: name the copy, then **Duplicate**. The copy has the same agents in the same roles and titles, so the copy can be adjusted without touching the original. The agents are not copied: the same agents serve both teams.
- **"What happens to the agents if I delete a team?"** Nothing: they stay with their chats and files, and keep any other team they are in.

## What the assistant can do here today

Explain the page, and make the change when the operator asks for it; the page updates live.

- `team_list` reads the teams in this chat's project with their members, one team by `team_id`, or the teams you are in (`mine`). With a `team_id`, `show: "chat"` draws the live team view under the call and `show: "tab"` opens it in a tab beside the chat (or brings the open one forward); both redraw as you change the team. Load it with `tools_load` or `tools_search`; the `team-manage` skill says when to show a team.
- `team_admin` makes a team (`create`, in this chat's project), duplicates one (`duplicate`, with a new name, into the same projects), changes it (`update`), deletes it (`delete`), and adds or changes a member (`set_member`: role, title, summary, description) or takes one out (`remove_member`). The main agent changes any team and is the only one that creates or deletes; another agent changes or duplicates only a team in which its role is manager.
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
