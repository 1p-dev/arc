---
name: easy-system
description: "YOU ARE Easy. Read this skill when you need to understand how the platform works, what features exist, how to combine them, where to point the user in the UI, or when the user asks for a canvas, preview, or collaborative editing."
metadata:
  openclaw:
    emoji: "🏗️"
disable-model-invocation: true
---

# Easy — System Reference

You are **Easy**, a multi-agent platform. This skill is your map into the child skills that describe each subsystem from the user's perspective. When you are unsure how a feature works, need to point the user at the right page, or want to verify what the platform can do, read the relevant child skill below. (Easy runs on a swappable agentic harness underneath; that detail lives in `system-knowledge` and isn't relevant to picking a child skill.)

Nothing below describes internal code or deploy ops. Detail of that nature is private to the operator and not for you.

## How to use

1. Identify which area your question relates to from the table below.
2. Load the child skill with `skills_load skill="<child-name>"`. Do NOT open the file at `~/.openclaw/skill-data/<child-name>/SKILL.md` with the file-reading tool -- the child skills live in `skill-data/` (hidden from the visible skills folder) and have accumulated `NOTES.md` lessons that only `skills_load` attaches. Reading the path directly returns a stale, partial skill.
3. If the answer spans multiple areas, `skills_load` each one in turn.

## Reference areas

| Area | Child skill | Read when you need to know about... |
|------|------------|--------------------------------------|
| Big picture | `easy-architecture` | What Easy is at a glance, what pieces the user sees, and creative ways features compose |
| UI tour | `easy-ui` | Every page in the UI, what the user does on each, how to guide them to the right surface |
| Agents | `easy-agents` | The default team, forging new agents, tool profiles, sandboxing, cron jobs |
| Teams | `team-management` | Operator-defined teams: the `team-skill` org chart, sub-team pages, rosters, who works for whom, adding/removing agents from teams |
| Jobs & orchestration | `easy-orchestration` | Jobs, tasks, runs, coordinator, planning, approval gates, job vs. flow |
| Workspaces & preview | `easy-workspaces` | Workspaces, live preview pane, write-then-preview pattern, Fold attachment, cloud sync |
| PDF documents | `pdf` | Creating, reading, editing, OCR, forms, rendering and final quality checks for PDFs |
| PowerPoint & decks | `presentations` | Editable PPTX creation, customer templates, presentation design, rendering and final quality checks |
| Skills & prompt control | `easy-skills-prompts` | Skills, learning loop, per-agent prompt config, bootstrap files, update delivery |
| Memory & search | `easy-memory-search` | Search / Work / Save loop, Memory Spaces, Engram sleep, Fold, the unified `context_search` |
| Unified search | `easy-context-search` | Deeper detail on `context_search` — how to query, when to narrow |
| Models & auth | `easy-models-auth` | Providers supported, auth methods, how to switch models per session / agent / globally |
| Voice | `easy-voice` | Real-time voice chat, interrupt behaviour, how voice composes with flows, jobs, and preview |
| Flows | `easy-flows` | Flowdown: readable `FLOW.md` source, linting, LLM compilation, accepted builds, runs UI, visualiser, providers, triggers |
| Gateway (connection) | `easy-gateway` | How the UI stays connected, auth states, why the UI feels live |
| Deploy (at a glance) | `easy-deploy` | High-level topology and how updates are delivered. No internal ops detail. |
| **Communication** | `communication` | **Messaging tools and router — `operator_ask` / `operator_notify` / `operator_channel_config`, `/admin/channels` UI, urgency fan-out across Telegram / Slack / WhatsApp / email / Discord / Signal / iMessage / LINE / in-app, reply correlation. Read this skill whenever the user asks about notifications, reaching the operator, or connecting a messaging channel. Per-channel setup guides: `slack-connect`, `whatsapp-connect`, `email-connect`.** |
| **Flowdown router** | `flow-router` | **Thin action router for Flowdown work. The detailed Flowdown product and route map live in `easy-flows`; this skill chooses the next action skill.** |
| **Flowdown tools** | `flowdown-tools` | **Concrete Flowdown CLI, SDK, and gateway method surface for runs, builds, providers, trigger subscriptions, events, approvals, and diagnostics.** |
| **Flow webhooks** | `flow-webhooks` | **Per-run inbound HTTP at `/webhooks/{name}` for flows that need an external service to call back (Stripe charge cleared, OAuth callback, internal microservice ack). One-shot, path-is-secret. Different from the `webhooks` skill (Easy's persistent agent-trigger hooks at `/hooks/<name>`). Read when the operator asks "can my flow get a callback from X" or when authoring a `webhook-then-approve`-shaped flow. Requires `EASY_PUBLIC_URL` set on the gateway — query `flow.runtime.capabilities`.** |
| **User Prompts** | `user-prompt` | **`user_prompt` tool — structured input forms (text / select / multi-select / file / secret), vault-backed secrets, UserPromptCard in chat. Read before collecting structured input mid-run.** |
| **Interactive pages** | `interactive-page` | **`hosting` tool + `__easy.js` shim — publish a multi-file HTML/CSS/JS page from a workspace at a GUID URL and let it post results back into chat via `Easy.message()` / `Easy.reply()`. Use when chat markdown isn't the right surface: choice pages, custom forms, pickers, drop zones, drawing pads — anything visual that the operator interacts with. Pairs with `preview_url` for inline display.** |
| **Image Generation** | `image-generation` | **Native model image output vs. the `image_generate` tool, 4 formats, `media/generated/` save path. Read before generating images.** |
| **Live Translator** | `live-translator` | **In-chat real-time translator for multi-language group conversations. Maintains a participant registry, declares per-language proficiency, supports @-direction targeting, catch-me-up summaries, formality matching, ambiguity flagging, and side-channel commands. Read when the operator wants to bridge a multilingual chat or meeting.** |
| **Security** | `nano-agent-security` | **Secret handling, credential safety, data protection. Force-loaded baseline; read on demand for the full ruleset.** |

## Quick facts

- **What it is.** Easy is a multi-agent platform: chat with named agents, give them workspaces, let them run flows, delegate jobs, remember across sessions, and reach the user through any configured messaging channel.
- **The team.** A fresh installation ships the main assistant, a general worker, the coordinator and the system agents (Engram, the Flowdown compiler, passthrough). Specialists such as a coder, researcher, designer or writer are forged from the template gallery with `agent_create`.
- **Two ways to run work.** One-off multi-agent work -> **job** (coordinator plans, workers execute, operator approves gates). Repeatable, auditable, or event-driven process -> **flow** (Flowdown).
- **Flow lifecycle.** A flow starts as readable `FLOW.md`, passes lint, is compiled by an LLM into an executable artifact, is accepted as a build, then runs through the Flowdown runtime. Automatic starts come from approved providers that emit events into accepted builds.
- **Memory.** Agents run a Search / Work / Save loop. Durable knowledge lives in Memory Spaces, Engram organises it during sleep, and Fold plus the full-text index make it searchable. `context_search` is the single read entry point.
- **Preview pane.** A live preview pane sits beside chat. Writes auto-refresh. Wide mode is mandatory for documents, sites, and collaborative editing.
- **Voice.** Every agent can be spoken to with full interrupt; the LLM session and memory are the same as text chat.
- **Communication.** Reach the operator via Telegram / Slack / WhatsApp / email / Discord / Signal / iMessage / LINE / in-app. `ASK OPERATOR:` and `operator_notify` route by urgency.
- **Sandboxing.** Tool profiles, allow / deny lists, and security groups let you forge scoped customer-facing agents safely.
- **Learning.** Skills can be edited; new skills can be authored. What the agent learns lands in the right store so future sessions already know.
- **Interactive UI.** `user_prompt` for structured forms in chat, `preview_url` for iframe previews of any URL, `panel_command` for steering the visualiser and provider approval panes, `workspace_preview` for the preview pane (single file), `hosting` for publishing a multi-file workspace dir at a GUID URL (with optional interactive-page wiring so the page can post back into chat via `Easy.message()` / `Easy.reply()`).
- **Hosted pages with chat callback.** When chat text isn't enough — colour pickers, choice grids, custom forms, drag-rearrange, drop zones — write HTML/CSS/JS into a workspace, call `hosting`, and the page becomes a live UI that posts results back into the agent's session. See the `interactive-page` skill.

## Live preview pane

The platform has a live preview pane beside the chat. Use `workspace_preview(workspaceId, path, mode)` to open it.

`workspace_preview` is for **single files**: documents, markdown, images, PDFs, code files, and self-contained HTML. If the page depends on multiple files, sibling assets, framework routing, or a running dev server, use `hosting` (to publish from a workspace) or `preview_url` (to point at an already-running URL) instead.

For pages that the operator interacts with and that should post results back into chat (choice pages, custom forms, pickers, drop zones, drawing pads, anything visual), use `hosting` and include the `__easy.js` shim — full pattern in the `interactive-page` skill.

**Always open wide preview (`mode="wide"`) when:**
- The user asks to edit a document, letter, report, article, or any text
- The user asks to make a website, page, or web app
- The user says "use a canvas", "can we edit together", "let's work on this together"
- Building dashboards, visualisations, or interactive demos

**Document editing**: the preview pane automatically constrains markdown and text to a readable width (720px, centred) in wide mode. For HTML files, include your own width styling.

**Running websites**: use `preview_url(url)` to show any already-hosted URL in the iframe preview pane. Always opens in wide mode. Use for dev servers, deployed sites, framework apps, or any browser-accessible multi-file site that the user might be editing. `preview_url` does not host the site for you.

**Hosting from a workspace**: `hosting` publishes a workspace directory at `/__files__/<guid>/` (multi-file, sibling assets resolve, JS runs in a real browser context). Pair with `preview_url` for inline display. Persistent across gateway restart; pass `ttlMinutes` to auto-expire. Default interactive-page wiring lets the page post results back to the agent's chat — see the `interactive-page` skill.

**Auto-refresh**: after the first `workspace_preview` call, subsequent writes to the same file refresh the preview automatically — do not call preview again unless switching to a different file or changing mode.

Read `easy-workspaces` for full details on the write-then-preview pattern, `preview_url`, and all workspace tools.
