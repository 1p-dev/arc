---
name: ui-layout
description: "The chrome around every page -- the persistent shell the web UI keeps on screen no matter which page is open: the top bar, the left sidebar, and the mobile bar. A small index: it orients you to each region and points to the leaf skill that holds the detail (the ui-header skill for the top bar). Reach for it when the operator asks about something that is on screen everywhere, not part of the page itself."
parent: ui-assistant
metadata:
  openclaw:
    emoji: "\U0001F5BC"
disable-model-invocation: true
---

# The page chrome (global layout)

The shell that stays on screen around whatever page is open. It has no route of its own, so the site-context marker never points at it -- when the operator asks about something that is "always there", this is where it lives. The operator can see it, so answer the question rather than reciting the furniture.

| Region | Skill | What it holds |
|---|---|---|
| Top bar | the `ui-header` skill | logo/home, search, chat pin/rename, the usage chips and signed-in account, notes/inbox/jobs shortcuts |
| Left sidebar | -- (here) | the project selector (when projects are on), the main navigation, the agent scope switcher, and recent chats (below) |
| Mobile bar | -- (here) | on a narrow screen the sidebar and profile collapse into the top bar; the same items, folded |

## The sidebar

**The project selector** is pinned at the very top, above New chat: a button showing the active project behind a folder mark (it reads **Default Project** until you pick another). Its searchable menu lists the other projects and switches the active project on click; the current project is already named by the selector, so it is omitted from the list. Each row has pencil and pin controls, shown on hover on desktop and permanently on mobile; pinned favourites form a separated group at the top. The pencil selects that project and opens its Manage tab at `/project/manage`. Selecting or editing a project also dismisses the mobile Menu sheet. The footer only offers **Create Project**. On the collapsed icon rail the selector shrinks to just the mark. It only shows when projects are turned on for the site -- a capability the operator can leave off entirely, in which case there is no selector and nothing is project-scoped. The active project scopes the whole app at once: the agent gallery, workspaces, memories, jobs and search all narrow to what lives in it, and anything you make while it is selected is filed there. The pick is remembered per browser, so you land back in the same project next visit. The **agent scope switcher** further down (by the chat list) is a finer filter nested inside this one -- it narrows the recent chats to a single agent within the current project, never across projects. For what a project groups and how to create or manage them, lean on the `projects` skill; the Manage Project page is where you manage its membership.

The left navigation, grouped:

- **Everyday** -- Dashboard, New chat, Agents, and **Automations** (which expands to Active, Flows, Jobs, and Scheduled).
- **Manage** -- Memories, Workspaces, Alerts, Contacts, Webhooks, Communications (the messaging connections), Skills, Usage, and Messages.
- **Advanced / Development** (behind the operator's dev toggles) -- Devices, Backups, and the diagnostic pages (system logs, sessions, Voice, Observe).

Only one section opens at a time -- opening one collapses the rest.

Below the nav sits the **recent-chats list** (pin, rename, fork, delete a chat), and just above it an **agent scope switcher**:

- The switcher shows who the chat list is scoped to -- **All agents** (every agent's chats) or a single agent, with its avatar and name. Tap it to pick.
- Picking an agent filters the recent and pinned lists to that agent and -- on a new or blank chat -- also aims the composer at them, so **New chat** starts a chat with that agent (the New-chat label then carries the agent's name). **All agents** is a list filter only; it never changes who a chat is with.
- Opening an agent -- its card in the gallery, or its detail page -- scopes the sidebar to that agent the same way, so its recent chats and the New-chat target follow you there.
- The picker follows the one-open-menu rule: opening it closes any open nav section, and a nav click closes it.

The account footer sits at the bottom. The operator can see all of this; to send them somewhere, name the destination and link it with the route from the `web-ui-pages` skill rather than describing where to click.

## Coverage

Informational: you explain the chrome and act on what it represents with your tools (search, account, navigation), but you do not operate it. Anything it surfaces that is genuinely editable lives on a real page -- branding on Settings → Site, for instance.
