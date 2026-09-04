---
name: ui-layout
description: "The chrome around every page -- the persistent shell the web UI keeps on screen no matter which page is open: the top bar, the left sidebar, the Admin menu, and the mobile bar. A small index: it orients you to each region and points to the leaf skill that holds the detail (the ui-header skill for the top bar, the ui-admin skill for the Admin menu). Reach for it when the operator asks about something that is on screen everywhere, not part of the page itself."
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
| Top bar | the `ui-header` skill | project identity and selector, search, provider status and Background services, live resources, notes and inbox shortcuts |
| Left sidebar | -- (here) | the main navigation, the agent scope switcher, and recent chats (below) |
| Admin menu | the `ui-admin` skill | the second, dark menu that replaces the sidebar across the Admin area; it resizes and collapses to an icon rail like the main sidebar, remembered separately |
| Mobile bar | -- (here) | on a phone, navigation moves to a bottom tab bar, and the full sidebar -- the same navigation, folders and recent chats -- opens as a slide-over drawer from it or with a horizontal swipe. Site assist works on a phone through a tab strip at the top of the content area that swaps between the page and its chat; the panel fills the content area above the bottom bar, opens only by a tap, and the strip hides where there is nothing to switch to |

## Project selector

The current project's avatar sits at the left of the top bar and opens the Dashboard. Beside it, the dark clipped-name and chevron control opens a searchable menu of the other projects; the avatar does not open the menu. The current project is already represented in the header, so it is omitted from the list. Each row has pencil and pin controls, shown on hover on desktop and permanently on mobile; pinned favourites form a separated group at the top. The pencil selects that project and opens its Overview at `/project`, where its details can be edited. The footer opens the current project's Overview or creates a project. The selector only appears when projects are enabled. The active project scopes the whole app, and the browser remembers the choice. For the project model and membership editing, use the `projects` skill and the Manage Project page.

On desktop the project identity occupies the same width the operator set with the sidebar's draggable edge. Its left edge follows the sidebar rows, while the contextual back control begins at the draggable seam. The topbar colour transition follows it. The open chat's own title and controls float over the chat surface at its top-left.

## The sidebar

The **agent scope switcher** by the chat list is a finer filter nested inside the selected project. It narrows recent chats to one agent within the current project, never across projects.

The left navigation, grouped:

- **Top rows** -- New chat and Dashboard.
- **Automations** -- a group that is also a link: Active (`/automations`), Flows (`/manage/flows`), Jobs (`/jobs`) and Scheduled (`/cron`).
- **Manage** -- Agents, Active Agents, Project, Memories, Files (the workspace list, `/workspaces`) and Contacts.
- **Admin** is a separate menu (`/admin`), reached from the account card at the foot of the navigation, with its own groups: Installation (Resources, Runtime, Branding, User, Usage, Backups), Models (Providers, Agent Models, Image Models, Voice, LLM Endpoints), Communications (Messaging, Phone lines, Webhooks, Alerts), Security (Vault, API keys, Devices), Memory (Engram, Skills, Fold, and Chat Index behind the Advanced toggle) and Developer (System Logs and Voice Harness behind Advanced, Observe behind Development). There is no Everyday, System or Advanced sidebar group.

Only one section opens at a time -- opening one collapses the rest.

Below the nav sits the **recent-chats list** (pin, rename, fork, hide or delete a chat), and just above it an **agent scope switcher**. The list's own header carries two controls: a filter reading **All** or **Unread only**, which narrows the non-pinned chats to those with unread agent messages, and **Mark all read** beside it, which clears the unread mark across exactly the scope on screen -- the selected project (or every project), narrowed to the selected agent. It confirms first, naming how many chats it will clear, and counts only chats the operator can actually see: archived and trashed ones are left alone. It changes nothing about the chats themselves.

The scope switcher:

- The switcher shows who the chat list is scoped to -- **All agents** (every agent's chats) or a single agent, with its avatar and name. Tap it to pick.
- Picking an agent filters the recent and pinned lists to that agent and -- on a new or blank chat -- also aims the composer at them, so **New chat** starts a chat with that agent (the New-chat label then carries the agent's name). **All agents** is a list filter only; it never changes who a chat is with.
- Opening an agent -- its card in the gallery, or its detail page -- scopes the sidebar to that agent the same way, so its recent chats and the New-chat target follow you there.
- The picker follows the one-open-menu rule: opening it closes any open nav section, and a nav click closes it.
- **Folders** group sidebar chats into named folders, nested as deep as needed. Drag chats in, or move them from a chat's menu or the selection bar; a chat lives in at most one folder, and pinning stays independent of it. Each folder row shows its chat and unread counts, collapses, renames inline, and carries its own actions menu. The pinned section keeps its own remembered order and cycles a density control (minimised / default / expanded), and the whole folders block tucks away under its persistent heading. The layout is saved per project on the platform, so it follows the operator across browsers and devices.
- **Hide** removes a chat from the recent and pinned lists without deleting it. Hidden chats remain available through Search and open normally. Open one from Search and choose **Unhide** in the chat actions to restore it to the sidebar. **Delete** is separate and moves the chat to Trash.
- **Select** in a chat's ellipsis or right-click menu starts multi-select with that chat checked. The whole row supports click, Ctrl/Cmd, Shift and pointer-drag selection; running chats are dimmed and unavailable. The sticky selection bar offers Hide, Move to folder, Move to project, Delete and Cancel, with no Select all action. Right-clicking any selected row opens those same bulk actions for the current selection.
- Bulk Hide affects the selected visible chats. Bulk Move changes only the selected chats, clears their session-loaded skills and leaves linked chats plus every project resource where they are; if the open chat moves, the header switches to its destination project and the chat stays open. Bulk Delete confirms first, includes linked child-chat trees, and offers reversible Trash or permanent deletion. Its progress dialog can be minimised while the operator works elsewhere, the same as a run started from Trash; a persistent notice restores it, and Cancel stops the remaining chats after the current one finishes.

The account footer sits at the bottom. Trash sits beside it with the deleted-chat count; its menu can empty Trash after confirmation. The operator can see all of this; to send them somewhere, name the destination and link it with the route from the `web-ui-pages` skill rather than describing where to click.

## Coverage

## The search box searches the page you are on

On a page that keeps a list -- Jobs, Agents, Skills, Activity, Files, Memories, Contacts, Scheduled, Automations and Flows -- the top bar's search box filters that list as the operator types. It says which page it will search ("Search Memories...", "Search Flows..."), so the box itself is the answer to "where is the search on this page". None of those pages has a search box of its own any more; if an operator is hunting for one, point them at the top bar.

Moving between the tabs of one list keeps what they typed, because they are still looking at the same set. Leaving for another page clears it. Anywhere else the box runs the ordinary global search instead.

## Ask about the page you are on

Most main pages carry a small **Explain more** button beside their title. It opens this panel with a question already asked about that page, so an operator who wants the longer version does not have to compose it. On Manage Project the question names that project.

Informational: you explain the chrome and act on what it represents with your tools (search, account, navigation), but you do not operate it. Anything it surfaces that is genuinely editable lives on a real page -- branding on Admin → Branding, for instance.
