---
name: ui-layout
description: "The chrome around every page: the top bar, the left sidebar with its chat list, folders, pins, filter cog and helper chats, the Admin menu, and the phone's bottom bar. Load when the operator asks about something on screen everywhere, not part of a page."
tags: [layout, chrome, shell, persistent, sidebar, top-bar, topbar, chat-list, recent-chats, folders, pinned, pin, cog, filter, unread, mark-all-read, helpers, lead, scheduled-runs, flow-runs, api-chats, hide, select, multi-select, move-to-project, team-room, agent-switcher, mobile, mobile-bar, bottom-bar, drawer, search-box, trash, index, region, orient, admin-menu, bell]
parent: ui-assistant
metadata:
  easy:
    emoji: "\U0001F5BC"
disable-model-invocation: true
---

# The page chrome (global layout)

The shell that stays on screen around whatever page is open. It has no route of its own, so the site-context marker never points at it -- when the operator asks about something that is "always there", this is where it lives. The operator can see it, so answer the question rather than reciting the furniture.

| Region | Skill | What it holds |
|---|---|---|
| Top bar | the `ui-header` skill | project identity and selector, search, provider status and Background services, live resources, notes, and the bell with its notifications panel |
| Left sidebar | -- (here) | the main navigation, the agent scope switcher, and recent chats (below) |
| Admin menu | the `ui-admin` skill | the second, dark menu that replaces the sidebar across the Admin area; it resizes and collapses to an icon rail like the main sidebar, remembered separately |
| Mobile bar | -- (here) | on a phone, navigation moves to a bottom tab bar of three tabs, Chat, Home (the Dashboard, lit across its whole section) and Admin, and the full sidebar -- the same navigation, folders and recent chats -- opens as a slide-over drawer from it or with a horizontal swipe. Site assist works on a phone through a tab strip at the top of the content area that swaps between the page and its chat; the panel fills the content area above the bottom bar, opens only by a tap, and the strip hides where there is nothing to switch to |

## Project selector

The current project's avatar sits at the left of the top bar and opens the Dashboard. Beside it, the dark clipped-name and chevron control opens a searchable menu of the other projects; the avatar does not open the menu. The current project is already represented in the header, so it is omitted from the list. Each row has pencil and pin controls, shown on hover on desktop and permanently on mobile; pinned favourites form a separated group at the top. The pencil selects that project and opens its Overview at `/project`, where its details can be edited. The footer opens the current project's Overview or creates a project. The selector only appears when projects are enabled. The active project scopes the whole app, and the browser remembers the choice. For the project model and membership editing, use the `projects` skill and the Manage Project page.

On desktop the project identity occupies the same width the operator set with the sidebar's draggable edge. Its left edge follows the sidebar rows, while the contextual back control begins at the draggable seam. The topbar colour transition follows it. The open chat's own title and controls float over the chat surface at its top-left.

## The sidebar

The **agent scope switcher** by the chat list is a finer filter nested inside the selected project. It narrows recent chats to one agent within the current project, never across projects.

The left navigation, grouped:

- **Top row** -- New chat.
- **Dashboard** -- a row that is also a section: the row opens Dashboard (`/dashboard`), and its chevron expands Active (`/automations`), Flows (`/manage/flows`), Jobs (`/jobs`), Scheduled (`/cron`) and Active Agents (`/manage/active-agents/by-project`). The section stays open on any of those pages.
- **Manage** -- Agents, Project, Memories, Files (the workspace list, `/workspaces`) and Contacts.
- **Admin** is a separate menu (`/admin`), reached from the account card at the foot of the navigation, with an Overview row and then its own groups: Installation (Resources, Runtime, Branding, User, Usage, Backups), Models (Providers, Agent Models, Image Models, Embedding Models, Voice Models, Judgement Models, LLM Endpoints), Communications (Agent Sharing, MCP, Messaging, Phone lines, Webhooks, Alerts), Security (Vault, API keys, Devices), Memory (Engram, Skills, Fold, and Chat Index behind the Advanced toggle) and Developer (System Logs, Observe, Development Testing and Voice Harness: System Logs and Voice Harness behind Advanced, the other two behind Development). There is no Everyday, System or Advanced sidebar group.

Only one section opens at a time -- opening one collapses the rest.

Below the nav sits the chat list -- **Folders** first, then **Pinned**, then the recent chats grouped by day -- with row actions to pin, rename, fork, hide or delete a chat, and just above it an **agent scope switcher**. The list's header carries one control, a **cog**, which opens a small menu (beside the sidebar on desktop, a drop-down on a phone) and closes as soon as a choice is made:

- **Chats** picks which kind of chat the list shows: **Lead** (the default: the chats a person started, with the chats agents spawned for them kept out of the way), **Helpers** (those spawned chats), **Scheduled runs**, **Flow runs**, **API chats**, or **All**. Under All there is no filtering at all, so the Status choice greys out rather than vanishing, and comes back as it was.
- **Status** narrows to **Unread** or **Read** chats, or **Any**.
- **Mark all read** carries the number of unread chats the current selection would clear and is disabled at zero. It clears the unread mark across exactly the scope on screen -- the selected project (or every project), the selected agent and the selected kind of chat -- so clearing the Lead view leaves a helper's unread mark alone. It confirms first, naming the selection and the count, counts only chats the operator can actually see (archived and trashed ones are left alone), and changes nothing about the chats themselves.
- **Reset** appears when the selection is off its default. A dot on the cog marks a non-default selection, and its tooltip says which ("Lead · Unread").

**Helper chats** also show around the chat they belong to, whatever the Chats filter. With a chat open that has helpers, its row slides open and its helpers sit below it, each with the agent's own face. Nothing is ever drawn above a chat's row. The list holds at least ten helpers, old ones included, and **More helpers (N)** at its foot reveals that chat's whole helper list in place. Clicking the open chat's own row folds the helper list away, leaving a chevron with the number of chats behind it, and the next click brings it back; the fold is forgotten when another chat is opened. Open a helper and the list stays anchored on the root chat's row, the open helper highlighted beneath it; when the root has no row in the list (the list follows the open chat's agent), a stand-in row for the root sits at the top with the helpers under it, and goes when the helper is left. A helper that has a row of its own while its root has none (it is pinned, or the Helpers filter is on) keeps its team on that row instead: an **Opened by** line under the row names the chat that opened it and opens that chat when clicked, and the helper's own helpers follow. Only that immediate parent is named; its own row leads further up. A pinned chat shows its team rows the same way. A helper opens like any other chat, from its row here, from the face row above the composer or from the helpers map (the `easy-ui` skill has those two), and the name shown is the one the agent that started it gave it.

A chat that more than one other installation has joined, a team room, wears a people icon on its row ("Team room"). The `ui-agent-sharing` skill has how such a chat works.

The scope switcher:

- The switcher shows who the chat list is scoped to -- **All agents** (every agent's chats) or a single agent, with its avatar and name. Tap it to pick.
- Picking an agent filters the recent and pinned lists to that agent and -- on a new or blank chat -- also aims the composer at them, so **New chat** starts a chat with that agent (the New-chat label then carries the agent's name). **All agents** is a list filter only; it never changes who a chat is with.
- Opening an agent -- its card in the gallery, or its detail page -- scopes the sidebar to that agent the same way, so its recent chats and the New-chat target follow you there.
- The picker follows the one-open-menu rule: opening it closes any open nav section, and a nav click closes it.
- **Folders** group sidebar chats into named folders, nested as deep as needed. Drag chats in, or move them from a chat's menu or the selection bar; a chat lives in at most one folder, and pinning stays independent of it. Each folder row shows its chat and unread counts, collapses, renames inline, and carries its own actions menu. The pinned section holds every chat pinned in the selected project (or every project) with the selected agent, whatever the Chats filter shows; it keeps its own remembered order (a chat pinned under another scope comes in at the top) and cycles a density control (minimised / default / expanded), and the whole folders block tucks away under its persistent heading. The layout is saved per project on the platform, so it follows the operator across browsers and devices.
- **Hide** removes a chat from the recent and pinned lists without deleting it. Hidden chats remain available through Search and open normally. Open one from Search and choose **Unhide** in the chat actions to restore it to the sidebar. **Delete** is separate and moves the chat to Trash.
- **Select** in a chat's ellipsis or right-click menu starts multi-select with that chat checked. The whole row supports click, Ctrl/Cmd, Shift and pointer-drag selection; running chats are dimmed and unavailable. The sticky selection bar offers Hide, Move to folder, Move to project, Delete and Cancel, with no Select all action. Right-clicking any selected row opens those same bulk actions for the current selection.
- Bulk Hide affects the selected visible chats. Bulk Move takes each selected chat's whole team with it (its lead and every helper chat), clears their session-loaded skills and leaves every project resource where it is. The confirmation counts the team ("Chat and 3 team chats moved to project"), and if the open chat moves, the header switches to its destination project and the chat stays open. Bulk Delete confirms first, includes linked child-chat trees, and offers reversible Trash or permanent deletion. Its progress dialog can be minimised while the operator works elsewhere, the same as a run started from Trash; a persistent notice restores it, and Cancel stops the remaining chats after the current one finishes.

The account footer sits at the bottom. Trash sits beside it with the deleted-chat count; its menu can empty Trash after confirmation. The operator can see all of this; to send them somewhere, name the destination and link it with the route from the `web-ui-pages` skill rather than describing where to click.

## The search box searches the page you are on

On a page that keeps a list (Jobs, Agents, Skills, Activity, Files, Memories, Contacts, Agent Sharing's People & agents tab, Scheduled, Active and Flows) the top bar's search box filters that list as the operator types. It says which page it will search ("Search Memories...", "Search Flows..."), so the box itself is the answer to "where is the search on this page". None of those pages has a search box of its own any more; if an operator is hunting for one, point them at the top bar.

Moving between the tabs of one list keeps what they typed, because they are still looking at the same set. Leaving for another page clears it. Anywhere else the box runs the ordinary global search instead.

## Ask about the page you are on

Most main pages carry a small **Explain more** button beside their title. It opens this panel with a question already asked about that page, so an operator who wants the longer version does not have to compose it. On Manage Project the question names that project.

## Coverage

Informational: you explain the chrome and act on what it represents with your tools (search, account, navigation), but you do not operate it. Anything it surfaces that is genuinely editable lives on a real page -- branding on Admin → Branding, for instance.
