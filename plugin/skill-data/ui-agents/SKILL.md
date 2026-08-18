---
name: ui-agents
description: "The Agents gallery (/agents) and the All agents page (/agents/all): project-scoped and all-project views of the default and forged team, how the operator finds and organises agents by tag, how to build a new one, and the site-wide ALL-AGENTS.md instruction file. Building runs through Forge -- the agent-router skill is the build router and the forge skill drives the panel. Per-agent editing lives on the agent's own detail page (no dedicated assist panel there; chatting with an agent happens on the main chat surface)."
parent: ui-assistant
metadata:
  openclaw:
    emoji: "\U0001F465"
disable-model-invocation: true
---

# Agents gallery (/agents)

The gallery of the selected project's agents -- the default team and any the operator has built. Cards sort by recent use, filter by tag (draggable tag tabs), and search by name. Clicking a card opens that agent's detail page; **New agent** opens Forge to build one. The grid is live, so an agent you create or change appears without a refresh. The `agents_list` tool is the authoritative roster the gallery mirrors -- answer "which agents do I have" from it rather than reciting the cards.

**Project scope.** The first row contains the draggable tag tabs on the left, with **All projects** and a **...** overflow on the right; the page title sits immediately below it, with **New agent** beside it. Searching the gallery is the top bar's box, not a field on the page. Zero-count tag tabs are omitted. When the tabs no longer fit, the visible prefix stays beside **All** and only the overflowing suffix moves into the **...** menu; the compact **New agent** action and project-scope switch remain on the right. Each tag tab is a route -- `/agents/tag/<tag>`, with the gallery itself at `/agents` -- so a tag is linkable, reloadable and reachable with Back. It nests under `/tag/` because `/agents/<name>` opens an agent; a tag that empties under the current scope returns to `/agents`. **All projects** is off by default. Turning it on adds `scope=all`, broadens the cards and every tab count to the whole instance, and preserves other query parameters, including across a tag change. Until selected-project membership is known, counts show an unknown mark and no global cards leak into the project view. When Projects is unavailable, the switch is hidden and the gallery shows every agent on the instance. The selected-project empty state offers to add existing agents or switch back to Default Project. Which project an agent belongs to is managed with the `projects` skill and its project tools.

## All agents (`/agents/all`)

Reached from **All agents** in the **...** overflow beside the All projects switch; that page links back the same way. It sits in the overflow because it edits the instructions every agent loads, which is too far-reaching to sit a stray click from New agent. (There is no longer a tab strip above the two.) It edits `ALL-AGENTS.md`, the instruction file loaded into **every** agent's prompt on this site, ahead of the project's `PROJECT-AGENTS.md` and the agent's own `AGENTS.md`. Every agent prompt already carries the resolved path of all three files, so an agent can write the right one itself; use the narrowest scope that fits, and tell the operator before a shared-scope write that it costs recurring prompt tokens on every future turn in that scope. The `nano-saving-memory` skill carries the full scope rule.

## What you can do here

- **Build a new agent.** This is the high-value action. The `agent-router` skill is the build router and safety checklist -- gather the whole shape (name, role, tools, skills) in one pass, then build, with the `forge` skill driving the chat-left / card-right panel **New agent** opens. The operator watches the card fill in as you go. Even while browsing **All projects**, creation inherits the concrete project selected in the global header.
- **Help them find the right agent.** The operator can see the grid, so do not recite it. Answer "which agent handles X" / "where's my Y agent", and point them at one by name (the `web-ui-pages` skill has the link rules).

## What lives elsewhere

- **Editing one agent** -- its profile, skills, tools, workspace, voice -- is on that agent's **detail page** (tabs: Info, Skills, Workspace, Task, Advanced). This skill has no dedicated panel there, so you cannot ride alongside it: either make the change through Forge, or point the operator to the tab they need.
- **Chatting with one agent** happens on the main chat surface: opening an agent (its card, or its detail page) scopes the sidebar and the New-chat target to that agent, and an `/agents/<id>/chat` link lands the operator in a chat with them. To start one, point at `/chat/<agentId>` (the `web-ui-pages` skill has the link rules).
- **Watching agents that are working now** is on [Active agents](/manage/active-agents/by-project). It groups genuinely live conversations by project and links each card to the exact chat. The `ui-active-agents` skill carries that page.
- **Organising by tag** is done in the grid (the operator drags the tag tabs). Treat tags as their filing system; reference a tag by name when you point them at a group.

## Memory

**Advanced -> Memory** shows the agent's canonical primary Memory, global shared Memories and the current structural model. Shared project connections are managed in Project Knowledge; global status is managed from Memories. Existing named ACL rows are legacy maintenance rather than the normal sharing path.

## Deep material

- The `agent-router` skill -- the build router and safety checklist; start here when the operator wants a new agent.
- The `forge` skill -- the panel skill `agent-router` hands off to, which drives the builder the "+" opens.
- The `agent-sandboxed` skill -- when the new agent is customer-facing: the sandbox lifecycle, tool clamps, and owner-only editing rules.

Coverage is partial: building is fully supported through Forge, but the gallery is mostly a place the operator browses, and deep per-agent edits happen on the detail page this panel cannot attach to.
