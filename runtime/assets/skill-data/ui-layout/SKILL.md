---
name: ui-layout
description: "The chrome around every page: the left sidebar (one column with the project selector as its title row, the nav, the chat list with folders, pins, filter cog and helper chats, and the person's card), hiding and peeking it from the top-left icon, the floating status corner with its search icon and the search pill, the Admin menu, and the phone's drawer and bottom bar. Load when the operator asks about something on screen everywhere, not part of a page."
tags: [layout, chrome, shell, persistent, sidebar, hide-sidebar, peek, sidebar-icon, project-selector, all-projects, status-corner, chat-list, recent-chats, folders, pinned, pin, cog, filter, unread, mark-all-read, helpers, lead, scheduled-runs, flow-runs, api-chats, hide, select, multi-select, move-to-project, team-room, agent-switcher, mobile, bottom-bar, drawer, search-box, search-icon, trash, index, region, orient, admin-menu, bell]
parent: ui-assistant
metadata:
  player-one:
    emoji: "\U0001F5BC"
disable-model-invocation: true
---

# The page chrome (global layout)

The shell that stays on screen around whatever page is open. It has no route of its own, so the site-context marker never points at it -- when the operator asks about something that is "always there", this is where it lives. The operator can see it, so answer the question rather than reciting the furniture.

| Region | Skill | What it holds |
|---|---|---|
| Left sidebar | -- (here) | one column: the project selector as the title row, beside the sidebar icon, the main navigation, the agent scope switcher and recent chats, and the person's card at the foot (below) |
| Status corner and search | the `ui-header` skill | floating at the top right: the chosen readouts (running agents, provider status and Background services, resources, jobs and others), notes, the bell with its notifications panel, and the chevron that chooses what shows; search: the corner's search icon, the new-chat page's floating pill, Ctrl K and the filter box on list pages; and the open chat's own controls, which stand beside the chat input |
| Admin menu | the `ui-admin` skill | the second, dark menu that replaces the sidebar across the Admin area; it resizes and collapses to an icon rail, remembered separately from the main sidebar |
| Phone | -- (here) | navigation is a bottom tab bar of three tabs, Chat, Home (the Dashboard, lit across its whole section) and Admin, and the full sidebar -- the same column, with the project selector as its title row and a search icon beside it -- opens as a slide-over drawer from the icon at the top left or with a swipe from the left edge. The top of the screen is a floating row: the sidebar icon at the left and the status corner at the right, with an open chat's **Live call** badge between them during a telephone call. The open chat's own controls fold into one vertical-dots button just above the chat input's right corner (the `ui-header` skill). Site assist works on a phone through a tab strip at the top of the content area that swaps between the page and its chat; the panel fills the content area above the bottom bar, opens only by a tap, and the strip hides where there is nothing to switch to |

There is no bar across the top of the page. The page runs to the top edge, and what floats over it (the sidebar icon, the search pill and the status corner) sits on one rounded surface. Content scrolls underneath them. A chat's own controls do not float there: they stand beside the chat input (the `ui-header` skill).

## Project selector

The project selector is the sidebar's title row, right of the sidebar icon: the current project's round avatar, its name with a muted line beneath (for a sub-project, the projects above it, such as "Northwind Holding › Europe"; otherwise its description), and a chevron. The avatar opens the Dashboard; the name and the chevron open a searchable menu below the row. **All projects** is its first option, then every project, the current one highlighted. A sub-project sits indented under its parent, at most three levels deep; groups sort by their top-level project, and a pinned sub-project stays under its parent. A search match shows with the projects above it. Every other project picker (moving a chat, Sidekick's scope, the New project dialog's **Parent project** field) shows the same tree. Each project has pencil and pin controls, shown on hover on desktop and permanently on a phone; pinned favourites form a separated group at the top. The pencil selects that project and opens its Overview at `/project`, where its details can be edited. On desktop the menu opens in place, filling the sidebar down to the person's card; on a phone it is a popup below the row. Its footer has one row, **New project**. In **All projects** the row's avatar is a red globe and the name reads "All projects" in red, so the wider scope is unmistakable. When projects are off, the title row shows the instance's name instead. The chosen project scopes the whole app, and the browser remembers the choice. For the project model and membership editing, use the `projects` skill and the Manage Project page.

A detail page (a job, an agent, a workspace) has its own back control in its header row, which steps back up a level.

## The sidebar

One column, 272px wide unless the operator drags its right edge (220 to 340px). From the top: the title row holding the project selector (the instance's name when projects are off; search is in the status corner, see the `ui-header` skill), **New chat**, the navigation, the chat list, and at the foot the person's card (avatar, name and description). The card opens the account menu: name and address (a press opens the operator's own contact card in Contacts), **Admin** (Overview), an **Often used** group (Runtime, Providers, Agent Models, Usage, Resources), **Dashboard** (https://dashboard.1p.dev, in a new tab, only where people sign in with a Player One account), **Help** and **Log out**.

**Hide and peek** (desktop; a phone has the drawer above). One icon at the top left of the page stays at the same spot in every state. With the sidebar shown, clicking it hides the whole sidebar and the page takes the full width. With it hidden, resting the pointer on the icon for a moment floats the sidebar over the page; it stays while the pointer is anywhere over it, closes a moment after the pointer leaves, and a click on the icon while it floats pins it again. Passing over the icon without resting does nothing, and the page's left edge never opens it. The browser remembers whether the sidebar is hidden. A job's detail page hides it while open and brings it back on leaving. While tabs are open beside a chat the sidebar is hidden and only floats: resting on the icon floats it, and a click never pins it.

The **agent scope switcher** by the chat list is a finer filter nested inside the selected project. It narrows recent chats to one agent within the current project, never across projects.

The left navigation, grouped:

- **Top row** -- New chat.
- **Dashboard** -- a row that is also a section: a click on the row opens Dashboard (`/dashboard`) and opens the section, as Manage opens, holding Flows (`/manage/flows`), Jobs (`/jobs`), Scheduled (`/cron`) and Active Agents (`/manage/active-agents/by-project`); its chevron folds the section away. The section stays open on any of those pages, and the row carries the count of flow runs in progress.
- **Manage** -- Agents, Teams, Project, Memories, Files (the workspace list, `/workspaces`) and Contacts.
- **Admin** is a separate menu (`/admin`), reached from the account menu on the person's card at the foot of the sidebar, with an Overview row and then its own groups: Installation (Resources, Runtime, Branding, User, Usage, Backups), Models (Providers, Agent Models, Decision Models, Image Models, Embedding Models, Voice Models, LLM Endpoints), Communications (Sharing, MCP, Messaging, Phone lines, Webhooks, Alerts), Security (Vault, API keys, Devices), Memory (Engram, Skills, Fold, and Chat Index behind the Advanced toggle) and Developer (System Logs, Observe, Development Testing and Voice Harness: System Logs and Voice Harness behind Advanced, the other two behind Development). There is no Everyday, System or Advanced sidebar group.

Only one section opens at a time -- opening one collapses the rest.

Below the nav sits the chat list -- **Folders** first, then **Pinned**, then the recent chats grouped by day -- with row actions to pin, rename, fork, hide or delete a chat, and just above it an **agent scope switcher**. The list's header carries one control, a **cog**, which opens a small menu (beside the sidebar on desktop, a drop-down on a phone) and closes as soon as a choice is made:

- **Chats** picks which kind of chat the list shows: **Lead** (the default: the chats a person started, with the chats agents spawned for them kept out of the way), **Helpers** (those spawned chats), **Scheduled runs**, **Flow runs**, **API chats**, or **All**. Under All there is no filtering at all, so the Status choice greys out rather than vanishing, and comes back as it was.
- **Status** narrows to **Unread** or **Read** chats, or **Any**.
- **Mark all read** carries the number of unread chats the current selection would clear and is disabled at zero. It clears the unread mark across exactly the scope on screen -- the selected project (or every project), the selected agent and the selected kind of chat -- so clearing the Lead view leaves a helper's unread mark alone. It confirms first, naming the selection and the count, counts only chats the operator can actually see (archived and trashed ones are left alone), and changes nothing about the chats themselves.
- **Reset** appears when the selection is off its default. A dot on the cog marks a non-default selection, and its tooltip says which ("Lead · Unread").

**Helper chats** also show around the chat they belong to, whatever the Chats filter. With a chat open that has helpers, its row slides open and its helpers sit below it, each with the agent's own face. Nothing is ever drawn above a chat's row. The list holds at least ten helpers, old ones included, and **More helpers (N)** at its foot reveals that chat's whole helper list in place. Clicking the open chat's own row folds the helper list away, leaving a chevron with the number of chats behind it, and the next click brings it back; the fold is forgotten when another chat is opened. Open a helper and the list stays anchored on the root chat's row, the open helper highlighted beneath it; when the root has no row in the list (the list follows the open chat's agent), a stand-in row for the root sits at the top with the helpers under it, and goes when the helper is left. A helper that has a row of its own while its root has none (it is pinned, or the Helpers filter is on) keeps its team on that row instead: an **Opened by** line under the row names the chat that opened it and opens that chat when clicked, and the helper's own helpers follow. Only that immediate parent is named; its own row leads further up. A pinned chat shows its team rows the same way. A helper opens like any other chat, from its row here, from the face row above the composer or from the helpers map (the `player-one-ui` skill has those two), and the name shown is the one the agent that started it gave it.

A chat that more than one other installation has joined, a team room, wears a people icon on its row ("Team room"). The `ui-sharing` skill has how such a chat works.

The scope switcher:

- The switcher shows who the chat list is scoped to -- **All agents** (every agent's chats) or a single agent, with its avatar and name. Tap it to pick.
- Picking an agent filters the recent and pinned lists to that agent and -- on a new or blank chat -- also aims the composer at them, so **New chat** starts a chat with that agent (the New-chat label then carries the agent's name). **All agents** is a list filter only; it never changes who a chat is with.
- Opening an agent -- its card in the gallery, or its detail page -- scopes the sidebar to that agent the same way, so its recent chats and the New-chat target follow you there.
- The picker follows the one-open-menu rule: opening it closes any open nav section, and a nav click closes it.
- **Folders** group sidebar chats into named folders, nested as deep as needed. Drag chats in, or move them from a chat's menu or the selection bar; a chat lives in at most one folder, and pinning stays independent of it. Each folder row shows its chat and unread counts, collapses, renames inline, and carries its own actions menu. The pinned section holds every chat pinned in the selected project (or every project) with the selected agent, whatever the Chats filter shows; it keeps its own remembered order (a chat pinned under another scope comes in at the top) and cycles a density control (minimised / default / expanded), and the whole folders block tucks away under its persistent heading. The layout is saved per project on the platform, so it follows the operator across browsers and devices.
- **Hide** removes a chat from the recent and pinned lists without deleting it. Hidden chats remain available through Search and open normally. Open one from Search and choose **Unhide** in the chat actions to restore it to the sidebar. **Delete** is separate and moves the chat to Trash.
- **Select** in a chat's ellipsis or right-click menu starts multi-select with that chat checked. The whole row supports click, Ctrl/Cmd, Shift and pointer-drag selection; running chats are dimmed and unavailable. The sticky selection bar offers Hide, Move to folder, Move to project, Delete and Cancel, with no Select all action. Right-clicking any selected row opens those same bulk actions for the current selection.
- Bulk Hide affects the selected visible chats. Bulk Move takes each selected chat's whole team with it (its lead and every helper chat), clears their session-loaded skills and leaves every project resource where it is. The confirmation counts the team ("Chat and 3 team chats moved to project"), and if the open chat moves, the sidebar's project row switches to its destination project and the chat stays open. Bulk Delete confirms first, includes linked child-chat trees, and offers reversible Trash or permanent deletion. Its progress dialog can be minimised while the operator works elsewhere, the same as a run started from Trash; a persistent notice restores it, and Cancel stops the remaining chats after the current one finishes.

**Trash** sits beside the person's card while it holds something, with the deleted-chat count; its menu can empty Trash after confirmation. The operator can see all of this; to send them somewhere, name the destination and link it with the route from the `web-ui-pages` skill rather than describing where to click.

## The search box on a list page

A page that keeps a list (Jobs, Agents, Skills, Activity, Files, Memories, Contacts, Sharing's People & agents tab, Scheduled, Active and Flows) carries a search box in its header row that filters that list as the operator types, and says which page it searches ("Search Memories...", "Search Flows..."). The `ui-header` skill has it with the rest of search.

## Ask about the page you are on

Most main pages carry a small **Explain more** button beside their title. It opens this panel with a question already asked about that page, so an operator who wants the longer version does not have to compose it. On Manage Project the question names that project.

## Coverage

Informational: you explain the chrome and act on what it represents with your tools (search, account, navigation), but you do not operate it. Anything it surfaces that is genuinely editable lives on a real page -- branding on Admin → Branding, for instance.
