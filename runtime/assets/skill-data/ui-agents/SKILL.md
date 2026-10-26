---
name: ui-agents
description: "The Agents gallery (/agents) and All agents page (/agents/all): the team by tag, New agent through Forge, the site-wide ALL-AGENTS.md file, and an agent's Permissions tab. Load when the operator asks which agents they have, wants a new agent, where an agent's settings are, or what an agent may run."
tags: [agents, gallery, team, tags, tag, forged, new-agent, build, all-agents, all-projects, project-scoped, instructions, detail-page, editing, tools-tab, permissions, permission-mode, site-default, blocked-programs, roster, chatting, default-agents, organise, allowed-programs, conservative, most-things, everything, custom, own-setting, allowed-for-good, add-a-program, info-tab, role-file, agents-file, notes-about-you, too-long, instruction-limit]
parent: ui-assistant
metadata:
  player-one:
    emoji: "\U0001F465"
disable-model-invocation: true
---

# Agents gallery (/agents)

The gallery follows the project selected in the sidebar's project row and shows that project's agents -- the default team and any the operator has built -- or every agent when **All projects** is selected. Cards sort by recent use, filter by tag (draggable tag tabs), and search by name. Clicking a card opens that agent's detail page; **New agent** opens Forge to build one when a concrete project is selected. The grid is live, so an agent you create or change appears without a refresh. The `oc_agents_list` tool is the authoritative roster the gallery mirrors -- answer "which agents do I have" from it rather than reciting the cards.

**Project scope.** The global project dropdown is the single scope control; **All projects** is its first entry, persists across pages and reloads, and broadens both cards and tag counts to the whole instance. A legacy `?scope=all` link seeds that selection once, but the URL is not the ongoing authority. The page's first row contains the draggable tag tabs on the left and a **...** overflow on the right; the title and **New agent** sit below it. Searching the gallery is the search box in the page's header row. Zero-count tag tabs are omitted. When the tabs no longer fit, the visible prefix stays beside **All** and only the overflowing suffix moves into the **...** menu. Each tag tab is a route -- `/agents/tag/<tag>`, with the gallery itself at `/agents` -- so a tag is linkable, reloadable and reachable with Back. It nests under `/tag/` because `/agents/<name>` opens an agent; a tag that empties under the current scope returns to `/agents`. Until project scope and membership are known, counts show an unknown mark and no global cards leak into a concrete-project view. When Projects is unavailable, the dropdown is hidden and the gallery shows every agent on the instance. The selected-project empty state offers to add existing agents or switch back to Default Project. Which project an agent belongs to is managed with the `projects` skill and its project tools.

## All agents (`/agents/all`)

Reached from **All agents** in the **...** overflow; its **Agents** button leads back. It sits in the overflow because it edits the instructions every agent loads, which is too far-reaching to sit a stray click from New agent. (There is no longer a tab strip above the two.) It edits `ALL-AGENTS.md`, the instruction file loaded into **every** agent's prompt on this site, ahead of the project's `PROJECT-AGENTS.md` and the agent's own `AGENTS.md`. Every agent prompt already carries the resolved path of all three files, so an agent can write the right one itself; use the narrowest scope that fits, and tell the operator before a shared-scope write that it costs recurring prompt tokens on every future turn in that scope. The `nano-saving-memory` skill carries the full scope rule. The file holds at most 25,000 characters: a save over that is refused with the size and how much to cut, and a file already longer (written by an agent or a shell) is flagged above its text, because every prompt leaves part of it out: "Shorten it so every agent reads all of it."

## What you can do here

- **Build a new agent.** This is the high-value action. The `agent-router` skill is the build router and safety checklist -- gather the whole shape (name, role, tools, skills) in one pass, then build, with the `forge` skill driving the chat-left / card-right panel **New agent** opens. The operator watches the card fill in as you go. In **All projects**, creation is disabled with **Choose a project to create one**; select a concrete project first.
- **Help them find the right agent.** The operator can see the grid, so do not recite it. Answer "which agent handles X" / "where's my Y agent", and point them at one by name (the `web-ui-pages` skill has the link rules).

## What lives elsewhere

- **Editing one agent** -- its profile, skills, permissions, tools, workspace, voice -- is on that agent's **detail page** (tabs: Info, Skills, Workspace, Task, Projects when Projects is on, Advanced). The Skills tab lists the skills the agent can load; a skill it is set up with that exists nowhere is listed above them under **Not found**, with where it is set, and a force-loaded or hinted one can be removed there. Info shows the agent's **Role** (`ROLE.md`) and **Agents** (`AGENTS.md`) files, held to the same 25,000-character limit and warning as All agents; there is no User file: what agents know about the operator is the notes on the operator's contact card, which Info links to (the `ui-contacts` skill). This skill has no dedicated panel there, so you cannot ride alongside it: either make the change through Forge, or point the operator to the tab they need. Under **Advanced -> Tools**, **Allow** adds tools on top of the agent's template (one the template already carries is greyed as redundant) and **Remove tools** offers every tool the agent can actually call, the core tools its profile grants included, badged **in profile**; a tool that cannot be ticked carries the reason, so nothing is silently untickable. **Advanced -> Voice** picks the agent's voice from its voice provider's list and holds the **Fast voice (OpenAI Realtime)** switch (Beta, off by default): calls with the agent then run wholly on OpenAI Realtime, faster but not the agent's usual model and without its tools, with the call's words still saved in the chat. It can be turned on only while OpenAI is connected for voice.
- **Chatting with one agent** happens on the main chat surface: opening an agent (its card, or its detail page) scopes the sidebar and the New-chat target to that agent, and an `/agents/<id>/chat` link lands the operator in a chat with them. To start one, point at `/chat/<agentId>` (the `web-ui-pages` skill has the link rules).
- **Watching agents that are working now** is on [Active agents](/manage/active-agents/by-project). It groups genuinely live conversations by project and links each card to the exact chat. The `ui-active-agents` skill carries that page.
- **An agent shared from another installation** carries a **Shared with you** badge on its card, in the agent picker and beside its name on every reply it sends in chat, and its detail page shows Info alone: Skills, Workspace, Task and Advanced are hidden, because its model, effort, tools, files and memory are set where it runs. A notice there says so, with **Refresh card** to ask that installation for its name, description and picture again. Publishing an agent, approving a request and ending that sharing are on Admin > Sharing, under Pairing.
- **Organising by tag** is done in the grid (the operator drags the tag tabs). Treat tags as their filing system; reference a tag by name when you point them at a group.

## Permissions

**Advanced -> Permissions** (`/agents/<id>/advanced/permissions`, the tab Advanced opens on) sets what the agent may run on this computer ("What Nova can run"), as one of three modes:

| Mode | Icon and colour | What it means |
|---|---|---|
| **Conservative** | shield with a tick, green | asks before every program it has not been allowed; inline code (`python3 -c`), heredocs and disguised commands ask even for an allowed program |
| **Most things** | half shield, blue | the everyday tools (a collapsed list of 90: `ls`, `git`, `python3`, `curl`, `ffmpeg`, the PDF and document tools such as `pdfinfo`, `pdftoppm`, `weasyprint` and `pandoc`, and the like) run without asking; anything new asks once |
| **Everything** | lightning bolt, orange | runs anything without asking |

**Custom (from Most things)**, violet sliders, appears as a fourth choice once a program is blocked or a tool changed on the Tools tab, naming the mode it came from; choosing a preset from there asks first ("Switch Nova to Conservative?", **Switch and clear**), then clears those changes, while programs answered Always stay allowed. In every mode a recursive forced delete is first confirmed by the agent itself, which sees what it would remove; where the mode asks about `rm`, the card follows. An agent follows the **site default** ("Uses the site default", greyed) until **Own setting** is switched on or a mode is chosen. Commands on a paired computer (Sidekick) follow that computer's access level instead, and the tab says so. Below the control is **Allowed for good** (**Allowed and blocked for good** once something is blocked): the programs answered **Always** on a card and the **Blocked** ones, each row switching between the two or removed with its ×. **Add a program** takes one name, without arguments, and saves it as **Always** or **Block**; a blocked program never runs, wherever it is installed, even under Everything. At the foot, **Site default** shows the mode every agent without its own setting follows, with **Change** (confirmed first: it reaches every agent without its own setting) and **Agents with their own setting**, each opening its own tab. The same site default is in the **Permissions** section at the foot of the notifications panel, whose **Manage** opens main's Permissions tab. A card's **No** only means "not this time". A sandboxed agent's tab says its commands run in its jail and lists its tools, with **Change them on the Tools tab**; a shared one's that its permissions are set where it runs, a passthrough's that it has no tools.

Agents cannot change any of this, their own or another agent's; they ask with the `permission_request` tool, and the operator answers on a card in that chat.

## Memory

**Advanced -> Memory** shows the agent's canonical primary Memory, global shared Memories and the current structural model. Shared project connections are managed in Project Knowledge; global status is managed from Memories. Existing named ACL rows are legacy maintenance rather than the normal sharing path.

## Deep material

- The `agent-router` skill -- the build router and safety checklist; start here when the operator wants a new agent.
- The `forge` skill -- the panel skill `agent-router` hands off to, which drives the builder the "+" opens.
- The `agent-sandboxed` skill -- when the new agent is customer-facing: the sandbox lifecycle, tool clamps, and owner-only editing rules.

Coverage is partial: building is fully supported through Forge, but the gallery is mostly a place the operator browses, and deep per-agent edits happen on the detail page this panel cannot attach to.
