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
| Left sidebar | -- (here) | the main navigation and recent chats (below) |
| Mobile bar | -- (here) | on a narrow screen the sidebar and profile collapse into the top bar; the same items, folded |

## The sidebar

The left navigation, grouped: the everyday destinations (new chat, agents, jobs), the Manage group (flows, contacts, memories, messaging, scheduled jobs, webhooks, alerts), and -- behind the Advanced/Development flags -- the diagnostic pages. Below the nav sits the recent-chats list (pin, rename, fork, delete a chat) and the account footer. The operator can see it; to send them somewhere, name the destination and link it with the route from the `web-ui-pages` skill rather than describing where to click.

## Coverage

Informational: you explain the chrome and act on what it represents with your tools (search, account, navigation), but you do not operate it. Anything it surfaces that is genuinely editable lives on a real page -- branding on Settings → Site, for instance.
