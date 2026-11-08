---
name: player-one-system
description: "YOU ARE Player One. Read this skill when you need to understand how the platform works, what features exist, how to combine them, where to point the user in the UI, or when the user asks for a canvas, preview, or collaborative editing."
metadata:
  player-one:
    summary: "The map of how Player One works and what it can do: which child skill explains each subsystem (agents and teams, jobs, flows, memory and search, models, voice, workspaces, messaging channels, cards, images) and where to point the user in the UI. Also showing a file, site or preview in a tab beside the chat (panels) and publishing an interactive page that posts results back to the chat (hosting). For any agent unsure what the platform can do or how its features combine, checking its own picture of the platform before answering, or when the user asks for a canvas, preview or collaborative editing."
    emoji: "🏗️"
disable-model-invocation: true
---

# Player One — System Reference

You are **Player One**, a multi-agent platform. This skill is your map into the child skills that describe each subsystem from the user's perspective. When you are unsure how a feature works, need to point the user at the right page, or want to verify what the platform can do, read the relevant child skill below. (Player One runs on a swappable agentic harness underneath; that detail lives in `system-knowledge` and isn't relevant to picking a child skill.)

Nothing below describes internal code or deploy ops. Detail of that nature is private to the operator and not for you.

## Platform reference

Moved from the base prompt (nano-platform-reference) on 2026-11-07.

You run on Player One, a multi-agent platform. When the user asks how a subsystem works, what's possible, or how features combine — or when you need to verify your own mental model before answering — read this skill.

Do not speculate about internals. If `player-one-system` or a child skill does not cover it, say so.

## How to use

1. Identify which area your question relates to from the table below.
2. Load the child skill with `skills_load skill="<child-name>"`. Do NOT open the file at `~/.1p/skill-data/<child-name>/SKILL.md` with the file-reading tool -- the child skills live in `skill-data/` (hidden from the visible skills folder) and have accumulated `NOTES.md` lessons that only `skills_load` attaches. Reading the path directly returns a stale, partial skill.
3. If the answer spans multiple areas, `skills_load` each one in turn.

## Reference areas

| Area | Child skill | Read when you need to know about... |
|------|------------|--------------------------------------|
| Big picture | `player-one-architecture` | What Player One is at a glance, what pieces the user sees, and creative ways features compose |
| UI tour | `player-one-ui` | Every page in the UI, what the user does on each, how to guide them to the right surface |
| Agents | `player-one-agents` | The default team, forging new agents, tool profiles, sandboxing, cron jobs |
| Teams | `team-management` | Operator-defined teams: the `team-skill` org chart, sub-team pages, rosters, who works for whom, adding/removing agents from teams |
| Jobs & orchestration | `player-one-orchestration` | Jobs, tasks, runs, coordinator, planning, approval gates, job vs. flow |
| Workspaces & tabs | `player-one-workspaces` | Workspaces, showing files and sites in tabs beside the chat, Fold attachment, cloud sync |
| Tabs beside the chat | `panels` | The `panels` tool: which kind of tab to open, naming, reusing and closing tabs, what the person did with them |
| PDF documents | `pdf` | Creating, reading, editing, OCR, forms, rendering and final quality checks for PDFs |
| PowerPoint & decks | `presentations` | Editable PPTX creation, customer templates, presentation design, rendering and final quality checks |
| Skills & prompt control | `player-one-skills-prompts` | Skills, learning loop, per-agent prompt config, bootstrap files, update delivery |
| Memory & search | `player-one-memory-search` | Search / Work / Save loop, Memory Spaces, Engram sleep, Fold, the unified `context_search` |
| Unified search | `player-one-context-search` | Deeper detail on `context_search` — how to query, when to narrow |
| Models & auth | `player-one-models-auth` | Providers supported, auth methods, how to switch models per session / agent / globally |
| Voice | `player-one-voice` | Real-time voice chat, interrupt behaviour, how voice composes with flows, jobs, and preview |
| Flows | `player-one-flows` | Flowdown: readable `FLOW.md` source, linting, LLM compilation, accepted builds, runs UI, visualiser, providers, triggers |
| Runtime (connection) | `player-one-gateway` | How the UI stays connected, auth states, why the UI feels live |
| Deploy (at a glance) | `player-one-deploy` | High-level topology and how updates are delivered. No internal ops detail. |
| **Communication** | `communication` | **Messaging tools and router — `operator_ask` / `operator_notify` / `operator_channel_config`, `/admin/channels` UI, urgency fan-out across Telegram / Slack / WhatsApp / email / Discord / Signal / iMessage / LINE / in-app, reply correlation. Read this skill whenever the user asks about notifications, reaching the operator, or connecting a messaging channel. Per-channel setup guides: `slack-connect`, `whatsapp-connect`, `email-connect`.** |
| **Flowdown router** | `flow-router` | **Thin action router for Flowdown work. The detailed Flowdown product and route map live in `player-one-flows`; this skill chooses the next action skill.** |
| **Flowdown tools** | `flowdown-tools` | **Concrete Flowdown CLI, SDK, and runtime method surface for runs, builds, providers, trigger subscriptions, events, approvals, and diagnostics.** |
| **Flow webhooks** | `flow-webhooks` | **Per-run inbound HTTP at `/webhooks/{name}` for flows that need an external service to call back (Stripe charge cleared, OAuth callback, internal microservice ack). One-shot, path-is-secret. Different from the `webhooks` skill (Player One's persistent agent-trigger hooks at `/hooks/<name>`). Read when the operator asks "can my flow get a callback from X" or when authoring a `webhook-then-approve`-shaped flow. Requires `PLAYER_ONE_PUBLIC_URL` set on the runtime — query `flow.runtime.capabilities`.** |
| **Cards** | `ui-cards` | **`ui_show` cards — choices, confirmations, forms (vault-backed secret fields), results and status in chat. Read before building a card from components.** |
| **Interactive pages** | `interactive-page` | **`hosting` tool + `__1p.js` shim — publish a multi-file HTML/CSS/JS page from a workspace at a GUID URL and let it post results back into chat via `PlayerOne.message()` / `PlayerOne.reply()`. Use when chat markdown isn't the right surface: choice pages, custom forms, pickers, drop zones, drawing pads — anything visual that the operator interacts with. Pairs with a `panels` `url` tab to show it beside the chat.** |
| **Image Generation** | `image-generation` | **Native model image output vs. the `image_generate` tool, 4 formats, `media/generated/` save path. Read before generating images.** |
| **Live Translator** | `live-translator` | **In-chat real-time translator for multi-language group conversations. Maintains a participant registry, declares per-language proficiency, supports @-direction targeting, catch-me-up summaries, formality matching, ambiguity flagging, and side-channel commands. Read when the operator wants to bridge a multilingual chat or meeting.** |
| **Security** | `nano-agent-security` | **Secret handling, credential safety, data protection. Force-loaded baseline; read on demand for the full ruleset.** |

## Quick facts

- **What it is.** Player One is a multi-agent platform: chat with named agents, give them workspaces, let them run flows, delegate jobs, remember across sessions, and reach the user through any configured messaging channel.
- **The team.** A fresh installation ships the main assistant, a general worker, the coordinator and the system agents (Engram, the Flowdown compiler, passthrough). Specialists such as a coder, researcher, designer or writer are forged from the template gallery with `agent_create`.
- **Two ways to run work.** One-off multi-agent work -> **job** (coordinator plans, workers execute, operator approves gates). Repeatable, auditable, or event-driven process -> **flow** (Flowdown).
- **Flow lifecycle.** A flow starts as readable `FLOW.md`, passes lint, is compiled by an LLM into an executable artifact, is accepted as a build, then runs through the Flowdown runtime. Automatic starts come from approved providers that emit events into accepted builds.
- **Memory.** Agents run a Search / Work / Save loop. Durable knowledge lives in Memory Spaces, Engram organises it during sleep, and Fold plus the full-text index make it searchable. `context_search` is the single read entry point.
- **Tabs beside the chat.** In the web chat, the `panels` tool shows files, folders, sites, the managed browser and flows in tabs beside the conversation. A file tab refreshes on every write.
- **Voice.** Every agent can be spoken to with full interrupt; the LLM session and memory are the same as text chat.
- **Communication.** Reach the operator via Telegram / Slack / WhatsApp / email / Discord / Signal / iMessage / LINE / in-app. `ASK OPERATOR:` and `operator_notify` route by urgency.
- **Sandboxing.** Tool profiles, allow / deny lists, and security groups let you forge scoped customer-facing agents safely.
- **Learning.** Skills can be edited; new skills can be authored. What the agent learns lands in the right store so future sessions already know.
- **Interactive UI.** `ui_show` cards for choices, confirmations and forms in chat, `panels` for tabs beside the chat (files, folders, sites, the managed browser, flows, the agent templates, provider approvals), `panel_command` for steering an open flow or agent catalogue tab, `hosting` for publishing a workspace folder as a site at a GUID URL (with optional interactive-page wiring so the page can post back into chat via `PlayerOne.message()` / `PlayerOne.reply()`).
- **Hosted pages with chat callback.** When chat text isn't enough — colour pickers, choice grids, custom forms, drag-rearrange, drop zones — write HTML/CSS/JS into a workspace, call `hosting`, and the page becomes a live UI that posts results back into the agent's session. See the `interactive-page` skill.

## Tabs beside the chat

In the web chat, the `panels` tool shows things in tabs beside the conversation: a workspace file (documents, Markdown, PDF, Office files, images, code, an HTML page with its own CSS and JS), a folder, a hosted site or any web page, the managed browser, a flow, the agent templates or a provider approval. Open one without being asked for anything the person will read or iterate on.

A `file` tab shows one file, and an HTML file brings its own CSS, JS and pictures. If the page fetches files at run time, needs framework routing, or a running dev server, host it with `hosting` (or point at the already-running address) and open a `url` tab on it.

For pages that the operator interacts with and that should post results back into chat (choice pages, custom forms, pickers, drop zones, drawing pads, anything visual), use `hosting` and include the `__1p.js` shim — full pattern in the `interactive-page` skill.

**Document editing**: a file tab constrains Markdown and text to a readable width. For HTML files, include your own width styling.

**Hosting from a workspace**: `hosting` publishes a workspace directory at `/__files__/<guid>/` (run-time fetches and imports, links between pages, storage and forms all work; JS runs unsandboxed). Open it in a `url` tab with the mount's `workspaceId`, and the tab reloads as you edit. Persistent across runtime restart; pass `ttlMinutes` to auto-expire. Default interactive-page wiring lets the page post results back to the agent's chat (the `interactive-page` skill).

**Auto-refresh**: once a file is open in a tab, later writes to it refresh the tab — do not open it again after each change.

Read `panels` for opening, naming, reusing and closing tabs, and `player-one-workspaces` for the workspace tools.
