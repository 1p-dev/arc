---
name: ui-projects
description: "The Manage Project page (/project): one project's agents, workspaces, memories, automations, contacts, skills and context connections, with its Knowledge, Instructions and Advanced tabs. Load when the operator asks what a project holds or wants to change its members, knowledge or instructions."
tags: [project, manage-project, project-teams, initiative, groups, members, agents, workspaces, memories, jobs, flows, scheduled-tasks, contact-lists, project-owned, knowledge, instructions, advanced, resources, overview, all-projects, concrete, selector, header, feature-gated, global, tabs]
parent: ui-assistant
metadata:
  player-one:
    emoji: "\U0001F5C2"
disable-model-invocation: true
---

# Manage Project (/project)

A project is the box round one initiative's work, with everything that belongs together kept together. Each project groups its **agents**, **workspaces**, **memories**, **jobs**, **flows**, **scheduled tasks**, and **contact lists**, so the rest of Player One shows just that work instead of the whole instance. It also records one standalone default Workspace with `manage` access. Jobs use that Workspace when no explicit Workspace is chosen. Default Project reuses the original automatic Home Workspace; each other new Project receives its own stable Workspace.

The page header is the project itself: its avatar, name and description, each editable in place (the avatar opens a picker, the name and description have pencils). There is no "Manage Project" label above it any more, and the **Explain more** button beside the name asks about that project by name. On the right of the header, **New project** creates another project, as the selector's footer does.

**Project scope lives in the sidebar's project row, not on this page.** The current project's avatar opens the Dashboard. The name and chevron beside it open the selector; its first option is **All projects**, followed by searchable concrete projects with pinned favourites, drawn as a tree: sub-projects sit indented under their parent, and the current project stays in the list, highlighted. For a sub-project the row's second line shows its path ("Northwind Holding › Europe"). Pinning a parent brings its whole group to the top; a pinned sub-project stays under its parent. A search match on a sub-project shows it with its parents. Every other project picker (moving a chat, the sidebar's selection menus, Sidekick's scope, the New project dialog) uses the same tree. A concrete selection narrows project-aware lists and makes project-owned creation available. **All projects** broadens those lists, hides **New chat** and the **Project** navigation row, and disables project-required writes until the operator chooses one project. Switching scope on a non-chat entity detail lands on the Dashboard; list pages refresh in place. An existing chat remains reachable and keeps global scope, while a blank or start-chat route restores the last valid concrete project (or Default Project).

The New project dialog has an optional **Parent project** field, which offers only projects that keep the tree within three levels and never Default Project. Creating a Project provisions its default Workspace, selects the Project, then opens a fresh main-agent chat already assigned to it. A hidden `setup-project` kickoff offers Agents, shared Knowledge, standalone Workspaces, related chats and Automations as explicit choices. It does not move existing work without confirmation.

**`/project` manages the *currently selected concrete* project** -- there is no separate all-projects list, and no per-project URL. In **All projects**, direct `/project/*` navigation returns to the Dashboard. With a concrete project selected, it has seven top-level tabs, each with its own route:

- **Overview** (`/project`) -- the project's editable name, description and avatar, headline counts (chats, agents, jobs, automations), recent chats, and a list of each kind of item with its count. The large avatar opens a picker for an uploaded logo/image, a searchable business icon, generated initials, or the regular project icon. The header shows a sub-project's path and a parent's **Sub-projects**, and the **Parent project** field changes the parent at once (the move takes this project's sub-projects with it). Neither appears for Default Project, which is never part of a tree.
- **Agents** (`/project/agents`) -- adds or removes ordinary agents from this project. Adding an agent also brings its primary Memory Space and canonical Workspace. Required `main` and System agents are locked; `general` starts attached and may be removed.
- **Automations** (`/project/automations`) -- Jobs, Flows and Scheduled Tasks in flat sub-tabs. Search and bulk-add or bulk-remove items. Jobs and scheduled tasks use **Move here**, since each belongs to one project at a time. Flows are at `/project/automations/flows`; scheduled tasks are at `/project/automations/scheduled-tasks`.
- **Resources** (`/project/manage`) -- Contact Lists, Teams and project Skills. **Teams** (`/project/manage/team`) adds or removes the teams this project can use, as Contact Lists do, with search and bulk selection; a team may be in several projects and its members need not be in this one (the `ui-teams` skill has the Teams page, which warns where a member is not). The nested **Project skills** route (`/project/manage/skills`) shows names, source library and visibility for skills owned by this project; skills a sub-project inherits from the levels above are listed on the page of the project that owns them. File bodies load only when the operator opens a preview. **Always loaded** adds the full body to each project prompt; **Hinted** adds metadata until needed; **Searchable** stays out of the prompt; **Routed only** is an exact-name child used through another skill.
- **Knowledge** (`/project/knowledge`) -- manages shared **Memory Spaces** by default, standalone **Workspaces** at `/project/knowledge/workspaces`, and **Fold Sources** at `/project/knowledge/fold-sources`. Adding a shared Memory Space or standalone Workspace asks whether the project may **Use as knowledge** (`use`) or **Use and update** (`manage`). For a Workspace this grants file access; semantic search also requires an intentional Fold attachment. Project defaults remain ordinary unbound working areas unless the operator chooses otherwise. Agent-owned Memory Spaces and Workspaces follow their owner and are managed with that agent. A Memory-Space-owned Workspace follows its Memory Space. Global Memory is managed from the Memory Space's Access page; the **Inherited** badge marks a Global connection. On a sub-project, what a level above passes on sits in the same lists after the project's own rows, nearest level first, with a **From <Project>** chip. Its access select uses the same words and adds **Remove**; an option above what the level above has stays listed, disabled, with a line naming the project that sets the limit. Removed rows fold into one "N items from <Project> removed · Show" line, and **Show** brings them back. On a project with sub-projects, each row's ⋮ menu has **Pass on to sub-projects** (on by default, except the project's own default Workspace, which holds its working files and stays off until switched on), and a row switched off shows a quiet **Not passed on** chip; any project can still connect that item directly. A middle level shows both controls on what it gets from above.
- **Instructions** (`/project/instructions`) -- the project's `PROJECT-AGENTS.md`. It is loaded into the prompt of every agent and chat in this project, after the site-wide `ALL-AGENTS.md` and before each agent's own `AGENTS.md`. Every line costs recurring prompt tokens on every turn in the project, so keep it short and consolidate rather than append. Agents can write the file themselves: each prompt carries its resolved path. Deleting the project removes it. A save over 25,000 characters is refused, and a longer file is flagged, as on All agents (the `ui-agents` skill).
- **Advanced** (`/project/advanced`) -- deletion safety. It shows the current impact, asks for a proposed migration destination, and starts a logged Site Assist review. The assistant inventories every chat and resource, proposes migrate/unlink/permanently-delete actions, and must get explicit confirmation before any write. The project itself is deleted last.

**How the tables on Agents, Automations, Resources and Knowledge read.** Each opens with a heading that says what it lists, a short count beside it and one line of explanation. Automations and Resources count what the project holds out of everything there is ("3 of 45 assigned"). Agents and Knowledge count the list as shown, so the count follows the search and the filter: "7 Memory Spaces", then "3 Memory Spaces in project" under **In project**. Under the heading is a row with the search box and, on Agents and Knowledge, the **All / In project / Available** switch. The table's first row holds **Select loaded**; once a row is ticked it also shows how many are selected and **Clear selected**, with the table's actions (**Add selected** and **Remove selected**, or **Move selected here** for jobs and scheduled tasks). The Fold Sources tab holds two tables: the Fold projects this project can connect, and under them the Fold Sources added by hand, which has **Add Fold Source** in its own row. Nothing in these tables is pinned to the top of the page.

Talk to the operator about "your projects" and "the work in this one", not links and entity ids.

## Acting on this area

- **See what's there.** The `project_list` tool lists the operator's projects with a count of each kind of item; the `project_get` tool reads one project and what it holds. Use these to answer "what's in the Client X project" or "which projects do I have".
- **Switch this chat.** The `project_current` tool reads or moves *this chat's* project -- which changes what this conversation creates and searches. Its team, the lead and every helper chat, moves with it. It does not touch the operator's own project selection in the sidebar, so say when you have moved the chat and its team rather than assuming the UI followed.
- **Change a project itself.** Creating and renaming a project, selecting its default Workspace, and editing which operational items belong to it are operator-facing admin actions. `project_admin` creates, updates (including the `parent`), deletes, sets an eligible standalone direct-`manage` default Workspace, or runs `repair_defaults`; `project_membership` manages agents, jobs, flows, scheduled tasks, contact lists and teams. Shared Memory Spaces and standalone Workspaces use `context_connections`. `repair_defaults` safely restores required `main` and System membership and provisions missing Project defaults without replacing valid choices. Deletion must follow the logged, confirmation-gated process in the `projects` skill; never collapse it into an immediate `project_admin` call. These tools are **operator/main only**; if they are not available to you, inspect with the tools above and hand the change to the operator or the page rather than working round it.
- **Manage project knowledge.** The `context_connections` tool is the shared server-side contract behind this tab. Use `inspect` for paged connection lists, `bulk_update` for project membership plus `use`/`manage` policy, and `inheritance_update` for the pass-on switch and a sub-project's setting on what it gets from above. These settings keep the Knowledge page tidy; describe them that way, never as keeping information private or separate. Explicit Global Memory or Workspace actions apply across projects and Global `manage` needs strong confirmation. The current chat project is the default; pass the project explicitly when acting for the project selected in the UI. In Site Assist, guide the operator through the tab or hand the requested change to main. Load `context-sources` for the precise relationship and confirmation rules.
- **Work with project skills.** The Skills section is ownership, not membership: a skill there belongs to this project and takes precedence for agents working in it. Use the `skill-router` skill for the project skill tool contract. Keep project-owned work here; use the shared Skills page for instance-wide skills.

The page reflects membership changes live, so prefer making the change over describing it, and lead with what the operator wants done rather than reciting what they can already see.

## Feature-gated

Projects can be **switched off** on a runtime. When it is off the sidebar has no project row and the page reads "Projects are not available on this runtime" -- the project tools will not be there either. Don't promise project scoping on an instance that doesn't have it.

## Related places

Selecting a project scopes these lists, so they are the common destinations from here. Each is shown to the operator as a readable label, never the bare path (`[Agents](/agents)`); or use the `page.navigate` panel command when they ask to be taken there:

- Agents -- `/agents`
- Workspaces -- `/workspaces`
- Memories -- `/manage/memories`
- Project Agents -- `/project/agents`
- Project Automations -- `/project/automations`
- Project Knowledge / Memory Spaces -- `/project/knowledge`
- Project Workspaces -- `/project/knowledge/workspaces`
- Project Fold Sources -- `/project/knowledge/fold-sources`
- Project Instructions -- `/project/instructions`
- Jobs -- `/jobs`
- Active conversations in this project -- `/manage/active-agents/by-project/<projectId>`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `projects` skill -- the platform model: what a project is (organisation, not a security boundary), how membership and inheritance work, that jobs and scheduled tasks belong to exactly one project, how System agents are locked into every project, and the full inspect-then-change routing to the project tools. Start there before reasoning about where something lives or moving work between projects.

Coverage is partial: listing projects, reading what one holds, and moving this chat's project are fully supported through the tools; creating, renaming, deleting a project and editing membership are the operator's -- on the page, or through the operator-only admin tools.
