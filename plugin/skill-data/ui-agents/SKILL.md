---
name: ui-agents
description: "The Agents gallery (/agents): the grid of every agent (default team plus forged), how the operator finds and organises them by tag, and how to build a new one. Building happens in the Forge panel -- load create-agent. Per-agent editing lives on the agent's own detail page (which has its own inline chat, no assist panel)."
parent: ui-assistant
metadata:
  openclaw:
    emoji: "\U0001F465"
disable-model-invocation: true
---

# Agents gallery (/agents)

The grid of every agent on the instance -- the default team and any the operator
has built. Cards sort by recent use, filter by tag (draggable tag tabs), and
search by name. Clicking a card opens that agent's detail page; the "+" opens
Forge to build a new one. The grid is live (it tracks the agent list), so an
agent you create or change appears without a refresh.

## What you can do here

- **Build a new agent.** This is the high-value action. Load `create-agent`
  (it owns the Forge flow -- the chat-left / card-right panel the "+" opens) and
  drive it: gather the whole shape (name, role, tools, skills) in one pass, then
  build. The operator watches the card fill in as you go.
- **Help them find the right agent.** The operator can see the grid, so do not
  recite it. Answer "which agent handles X" / "where's my Y agent", and link a
  specific one with `/agents/<id>` (load `web-ui-pages` for the link rules).

## What lives elsewhere

- **Editing one agent** -- its profile, skills, tools, workspace, voice -- is on
  that agent's **detail page** (`/agents/<id>`). That page has its own inline
  chat and no assist panel, so you cannot ride alongside it: either make the
  change through Forge / `create-agent`, or point the operator to the tab they
  need.
- **Organising by tag** is done in the grid (the operator drags the tag tabs).
  Treat tags as their filing system; reference a tag by name when you point them
  at a group.

## Tools and events

- `create-agent` (and the Forge verbs it documents) -- the only path to build or
  substantially edit an agent from here.
- The gallery rides the agent list, so any agent you create or update through
  your tools shows up live; nothing here needs a manual refresh.

Coverage is partial: building is fully supported through Forge, but the
gallery is mostly a place the operator browses, and deep per-agent edits happen
on the detail page this panel cannot attach to.
