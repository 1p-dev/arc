---
name: easy-ui
description: "Tour of the Easy UI: sidebar navigation, every main page, what the user does on each, and how pages link together. Read this to answer 'how do I ...?' questions or to guide a user to the right place in the interface."
metadata:
  openclaw:
    emoji: "🧭"
disable-model-invocation: true
---

# The Easy interface

The Easy UI is a single-page web app. The left sidebar holds navigation and the recent session list; the main area shows whichever page is active. The whole UI updates live over a persistent connection — you rarely need to refresh.

## Sidebar layout

The sidebar is grouped into top-level entries, a **Manage** expander, and an **Advanced** expander. Recent chat sessions are listed underneath, grouped by day.

### Top level

| Entry | Route | What the user does here |
|-------|-------|------------------------|
| **Chat** | `/` or `/chat/*` | The main conversation surface. Chats with an agent (default is the main agent, **Agency**). Recent sessions appear in the sidebar below; clicking one reopens the conversation. |
| **Jobs** | `/jobs` | Browse and manage all jobs on the platform. Filters: All / Active / Completed / Archived. Search bar. Each row shows the job's title, description, run + task counts, active-count chip, and agents on the team. Click a job to open its detail page. |
| **Jobs → Messages** | `/activity` | Cross-job message / activity feed. The operator's inbox for "operator" sentinel messages and agent-to-agent traffic. |
| **Agents** | `/agents` | Grid of every agent (default team + forged). Shows avatar, name, role, model, and recent-activity indicator. Click an agent to open their detail page (`/agents/:name`). |
| **Agents → Skills** | `/skills` | Skill catalogue with search. Browse every skill on the platform, see its description, enable / configure skills that need credentials. |

### Manage (expander)

The Manage group is where operators tend to live when they are shaping the platform rather than chatting with it.

| Entry | Route | What the user does here |
|-------|-------|------------------------|
| **Workspaces** | `/workspaces` | List of all workspaces (default + agent + named). Create, delete, pin, attach cloud storage, attach Fold. Click a workspace to open its files (`/workspaces/:id`). |
| **Flows** | `/manage/flows` | Live + historical Flowdown artifact runs. Filters (All / Active / Completed / Failed), search, server-side pagination (20/page). Click a run to open its detail with live visualiser, runtime logs, saved result, and event log (`/manage/flows/:runId`). |
| **Scheduled Jobs** | `/cron` | Cron jobs. Create, edit, run-now, delete. Shows next fire time, last run, target agent, delivery mode. Has presets for morning briefing, nightly report, weekly digest. |
| **Communication** | `/manage/communication` | Messaging channels (Telegram, Slack, WhatsApp, email, Discord, Signal, iMessage, LINE, in-app). Connect or disconnect channels, test, route urgency tiers, see inbound / outbound activity. |
| **Usage** | `/usage` | Token / cost usage across providers, agents, sessions. Time-range filtering, per-provider breakdown. Use to answer "where is the spend going?". |

### Advanced (expander)

Always shows **Backups**. The dev-mode toggle (in Settings → Appearance) reveals additional surfaces.

| Entry | Route | What the user does here |
|-------|-------|------------------------|
| **Backups** | `/backups` | Snapshot / restore platform state. Create a backup, browse previous ones, download, restore. |
| **Sessions** *(dev mode)* | `/debug/sessions` | Raw session browser — every agent session with transcripts, metadata, token counts. For debugging agent behaviour. |
| **System Logs** *(dev mode)* | `/debug/logs` | Live-tailing platform log viewer with filters. |
| **Voice** *(dev mode)* | `/voice` | Standalone voice-chat page. Regular voice usage sits inline in chat; this is the dedicated page for voice-only interaction and diagnostics. |

## Other pages

Routes not in the sidebar but reachable from the UI:

| Route | What it is |
|-------|-----------|
| `/agents/new` | **Agent Forge** — create a new agent. Pick name, avatar, role, strengths, tool profile, initial skills. |
| `/agents/:name/*` | **Agent detail** — conversation history with that agent, their profile, tool list, voice config, prompt config, danger zone (delete). |
| `/jobs/:jobId` | **Job detail** — plan, team, runs, tasks, messages, activity, and per-task session transcripts. Approve or reject planned tasks here. |
| `/workspaces/:workspaceId` | **Workspace files** — drag-and-drop file manager, file viewer, Fold panel (attach / detach / reindex / search / stats). |
| `/manage/flows/:runId` | **Flow run detail** — live visualiser + right rail with run metadata, source/build traceability, inputs, progress, saved result, and event log. Events and step rows pan the canvas to the matching card when step information is available. |
| `/search` | Dashboard / global search — active-job count, unread messages, recent agents, cross-index search box. |
| `/settings/*` | **Settings** — tabs for Providers (credentials + auth-profile order), Models (the Model Router: `/settings/models` default chain, `/settings/models/routing` rules + simulator), Voice (health + per-voice), Appearance (theme, dev mode, site name), Search (Session Index config), plus a gateway restart action. |

## The chat page in detail

The chat page is the default and the one the user spends most time on.

- **Composer** at the bottom. Type, send. Slash commands live here (`/model` to switch model for this session, `/verbose`, etc.).
- **Model picker** in the composer footer shows the active model; click to open a multi-column picker filtered by provider with a search box.
- **Preview / canvas pane** on the right when `workspace_preview` or `preview_url` has been called. Refreshes automatically as files change.
- **Right panel tools** — the agent can open a Flowdown visualiser, file preview, or other tool in the right pane via tool calls.
- **Voice orb** — toggle voice with the mic button. The orb pulses with audio and shows word captions.
- **User-prompt cards** — when an agent calls `user_prompt`, the form appears inline as a card in the thread (text / select / multi-select / file / secret fields).
- **Chat widget** — floating chat bubble available on any page, so the user can ask main for help without leaving the current page.

## Settings at a glance

Settings (`/settings`) is tabbed:

- **Providers** — connect LLM providers (token paste / OAuth / CLI / custom API key). Test credentials via the passthrough agent. See which providers have OAuth refresh available. Reorder provider auth profiles when a provider has multiple.
- **Models** — the Model Router. "Default" sub-tab (`/settings/models`): the catch-all chain (primary + fallbacks, drag to reorder). "Advanced Routing" (`/settings/models/routing`): ordered first-match rules (conditions on agent / surface / voice / task / job / flow / channel AND together; rows drag to reorder, switch to enable, pencil opens the rule editor modal), per-rule roles with red warnings for weak models, and named lists. "Simulate" (`/settings/models/simulate`): try a context and see which rule matches. Changes apply on the next message — no restart.
- **Voice** — ElevenLabs health, default voice assignments per agent, voice config.
- **Appearance** — theme (light / dark), site name + description, developer mode toggle.
- **Search** — Session Index configuration (reindex, limits).
- **Gateway** — restart the gateway (with confirmation).

## The update banner

When the platform ships a new version, an update banner appears above the main content with what's new. The user clicks through or dismisses; the banner is one-time per version per browser.

## Live indicators

The UI is event-driven, so several spots update without the user doing anything:

- **Sidebar "Flows" badge** — count of currently-active flow runs. Live.
- **Agent cards on the Agents page** — session count, heartbeat indicator.
- **Jobs page chips** — `active` count updates as runs move through state.
- **Chat composer** — streaming assistant tokens, tool-call activity, interruption hints.
- **Voice orb** — audio-reactive pulsing + word captions while the agent is speaking.

## Creative compositions

Knowing the UI lets you give the user useful next-step pointers:

- "I'll kick off that long-running piece as a **job** — you can watch it at `/jobs/:id` and approve the plan before anything destructive runs."
- "I've started a flow — you can see it running live at `/manage/flows` and click through to watch the logs, result, and visualiser."
- "Connect Slack at `/manage/communication` and I can ping you there when this finishes."
- "Your **scheduled tasks** live at `/cron` — jump there to see what's set to run and when; you can run any of them now from the row actions."
- "Enable dev mode in `Settings → Appearance` to get the Sessions / System Logs surfaces; I can then point you at the exact session where that happened."
- "Attach Fold to your workspace from `/workspaces/:id` and I'll start finding matches by meaning instead of keyword."

## Related skills

- `easy-architecture` — high-level picture of the pieces behind the UI
- `easy-agents` — the agents surface; forging; tool profiles
- `easy-orchestration` — jobs and how the job detail page maps to the model
- `easy-workspaces` — workspace pages + preview canvas
- `easy-flows` — runs management UI + visualiser detail
- `easy-models-auth` — providers and model settings
- `easy-memory-search` — where the search box pulls its results from
- `easy-voice` — voice orb and dedicated voice page
