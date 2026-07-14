---
name: ui-agents
description: "The Agents gallery (/agents): the grid of every agent (default team plus forged), how the operator finds and organises them by tag, and how to build a new one. Building runs through Forge -- the create-agent skill is the build router and the forge skill drives the panel. Per-agent editing lives on the agent's own detail page (no dedicated assist panel there; chatting with an agent happens on the main chat surface)."
parent: ui-assistant
metadata:
  openclaw:
    emoji: "\U0001F465"
disable-model-invocation: true
---

# Agents gallery (/agents)

The grid of every agent on the instance -- the default team and any the operator has built. Cards sort by recent use, filter by tag (draggable tag tabs), and search by name. Clicking a card opens that agent's detail page; the "+" opens Forge to build a new one. The grid is live, so an agent you create or change appears without a refresh.

**Project scope.** When Projects is switched on and a project is picked from the dark project-name selector in the header, this grid shows only that project's agents, and the empty state offers to add existing agents to the project or switch back to Default Project. Which project an agent belongs to is managed with the `projects` skill and its project tools.

## What you can do here

- **Build a new agent.** This is the high-value action. The `create-agent` skill is the build router and safety checklist -- gather the whole shape (name, role, tools, skills) in one pass, then build, with the `forge` skill driving the chat-left / card-right panel the "+" opens. The operator watches the card fill in as you go.
- **Help them find the right agent.** The operator can see the grid, so do not recite it. Answer "which agent handles X" / "where's my Y agent", and point them at one by name (the `web-ui-pages` skill has the link rules).

## What lives elsewhere

- **Editing one agent** -- its profile, skills, tools, workspace, voice -- is on that agent's **detail page** (tabs: Info, Skills, Workspace, Task, Advanced). This skill has no dedicated panel there, so you cannot ride alongside it: either make the change through Forge, or point the operator to the tab they need.
- **Chatting with one agent** no longer lives on the detail page -- there is **no Chat tab** any more. It happens on the main chat surface: opening an agent (its card, or its detail page) scopes the sidebar and the New-chat target to that agent, so an old `/agents/<id>/chat` link simply lands the operator in a chat with them. To start one, point at `/chat/<agentId>` (the `web-ui-pages` skill has the link rules).
- **Watching agents that are working now** is on [Active agents](/manage/active-agents/by-project). It groups genuinely live conversations by project and links each card to the exact chat. The `ui-active-agents` skill carries that page.
- **Organising by tag** is done in the grid (the operator drags the tag tabs). Treat tags as their filing system; reference a tag by name when you point them at a group.

## Memory

Which memory systems an agent recalls from is set on its detail page: **Advanced -> Memory** lists every system with a toggle that controls whether it feeds that agent's `context_search` fan-out. Each toggle writes a named search grant for that agent (an `s: true` row via the `memory_systems.update_access` RPC -- the `*` fallback row never counts for fan-out), and switching one on also grants read.

## Deep material

- The `create-agent` skill -- the build router and safety checklist; start here when the operator wants a new agent.
- The `forge` skill -- the panel skill `create-agent` hands off to, which drives the builder the "+" opens.
- The `sandboxed-agent` skill -- when the new agent is customer-facing: the sandbox lifecycle, tool clamps, and owner-only editing rules.

Coverage is partial: building is fully supported through Forge, but the gallery is mostly a place the operator browses, and deep per-agent edits happen on the detail page this panel cannot attach to.
