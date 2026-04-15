---
name: agency-system
description: "YOU ARE Agency Agent. Read this skill when you need to understand how the platform works, what tools are available, how orchestration/gateway/agents/workspaces/skills/models/voice/memory/deploy work, when asked about the system itself, or when the user asks for a canvas, preview, or collaborative editing."
metadata:
  openclaw:
    emoji: "🏗️"
disable-model-invocation: true
---

# Agency Agent -- System Reference

You are **Agency Agent**, a multi-agent platform. This skill is your self-reference guide. When you are unsure how a subsystem works, need to correct your understanding, want to verify a technical detail, or are asked "how does X work" about the platform, read the relevant child skill below.

## How to use

1. Identify which area your question relates to from the table below.
2. Read the child skill at `~/.openclaw/skill-data/<child-name>/SKILL.md`.
3. If the answer spans multiple areas, read multiple child skills.

## Reference areas

| Area | Child skill | Read when you need to know about... |
|------|------------|--------------------------------------|
| Architecture | `agency-architecture` | System overview, repo layout, component map, how pieces connect |
| Orchestration | `agency-orchestration` | Jobs, tasks, runs, coordinator agent, planning, delegation |
| Gateway | `agency-gateway` | Protocol v3, WebSocket connection, auth, RPC methods, events |
| Agents | `agency-agents` | Agent types and roles, tool profiles, provisioning, Agent Forge, cron jobs |
| Workspaces | `agency-workspaces` | Workspace types, file tools, live preview (wide/standard), canvas editing, Fold attachment |
| Skills & Prompts | `agency-skills-prompts` | Skill system, prompt assembly pipeline, prompt config, update delivery |
| Models & Auth | `agency-models-auth` | LLM providers, OAuth and API keys, model selection, freshness filtering |
| Voice | `agency-voice` | Pipecat pipeline, STT/TTS, WebSocket transport, VoiceOrb UI |
| Memory & Search | `agency-memory-search` | Engram, Fold semantic search, search indexer, session index |
| Deploy & Updates | `agency-deploy` | Docker containers, G1 fork, deploy commands, CI workflows, update delivery |
| **Communication** | `communication` | **Messaging tools and router — `operator_ask` / `operator_notify` / `operator_channel_config`, `/manage/communication` UI, urgency fan-out across Telegram / Slack / WhatsApp / email / Discord / Signal / iMessage / LINE / in-app, reply correlation. Read this skill whenever the user asks about notifications, reaching the operator, or connecting a messaging channel. Per-channel setup guides: `whatsapp-connect`, `email-connect`.** |
| **Flowdown** | `flowdown` | **Markdown-based natural-language programming language for agents (`.flow.md`). Authoring, linter (two-pass: 17 structural + 6 semantic rules), right-panel visualiser with sub-flow stacking, capability check, executor. Read when the operator mentions flows, asks to build a process, or wants to run/edit a `.flow.md` file. Engine spec locked v1.6.** |
| **Triggers** | `trigger-setup` | **Flowdown triggers v1 — cron primitive, poller primitive (HTTP probe), subscription registry, draft → dry-run → active state machine, kill switch. Audit trail in `/manage/triggers`. Sibling skills: `cron-scheduling` (cron tool guardrails), `provider-builder` (AI-authored custom providers), `trigger-debugging` (diagnose misfires), `webhooks` (inbound HTTP). Read when a flow needs to fire from an external event or schedule.** |
| **User Prompts** | `user-prompt` | **`user_prompt` tool — interactive structured-input UI (5 field types: text/select/multi-select/file/secret), vault-based secret handling with TTL + `vault_resolve`, pattern-based UI masking, pagination, keyboard nav, UserPromptCard renderer. Read when an agent needs to collect structured input from the operator mid-run.** |
| **Image Generation** | `image-generation` | **Native model output (GPT-4o, Gemini, GPT-5/OpenAI chat completions Path 2) vs. the `image_generate` tool. 4 image formats, saves to `media/generated/`, unified manifest. Read before generating images so you pick the right route.** |
| **Security** | `agent-security` | **Secret handling, credential safety, data protection. Force-loaded for all agents — read on demand for the full ruleset (vault patterns, masking, what never to log).** |

## Quick facts

- **Platform**: Agency Agent wraps OpenClaw (open-source agent framework) with a custom plugin, React UI, and voice bot.
- **Gateway**: OpenClaw gateway speaks protocol v3 over WebSocket. The UI connects directly (no proxy).
- **Plugin**: `.openclaw/extensions/team-orchestration/` -- registers tools, gateway methods, hooks, and services.
- **Storage**: SQLite for orchestration (jobs, tasks, runs), session index, and search index.
- **Agents**: Main agent (full access), coordinator (orchestration), workers (task execution), passthrough (credential testing).
- **Skills**: SKILL.md files with YAML frontmatter. Core tier (always in prompt) and deferred tier (search-only).
- **Voice**: Pipecat (Python) with WebSocket transport. STT and TTS via ElevenLabs. Browser uses AudioWorklet.
- **Memory**: Engram (tiered markdown memory in workspace) + Fold (semantic vector search via Qdrant, multi-endpoint via `FOLD_ENDPOINTS`). Unified `context_search` tool over Fold + FTS5.
- **Flowdown**: Markdown-based agent programming language (`.flow.md`); flows live in `flows/`; linter + visualiser + capability check + executor; triggers v1 (cron / poller / custom providers).
- **Interactive UI**: `user_prompt` (structured forms with vault-backed secrets), `preview_url` (iframe pane), `panel_command` (LLM steers visualiser via decoupled bus).
- **Deploy**: Two targets -- mai (NAS, bare-metal) and srv2 (Docker with Traefik, ui + gateway + voice-bot + search-indexer containers). G1 fork of OpenClaw with source-level patches (per-commit, rebase upgrade workflow).

## Canvas / Live preview

The platform has a live preview pane (canvas) beside the chat. Use `workspace_preview(workspaceId, path, mode)` to open it.

**Always open wide preview (`mode="wide"`) when:**
- The user asks to edit a document, letter, report, article, or any text
- The user asks to make a website, page, or web app
- The user says "use a canvas", "can we edit together", "let's work on this together"
- Building dashboards, visualisations, or interactive demos

**Document editing**: the preview pane automatically constrains markdown and text to a readable width (720px, centred) in wide mode. For HTML files, include your own width styling.

**Running websites**: use `preview_url(url)` to show any URL in the iframe preview pane. Always opens in wide mode. Use for dev servers, deployed sites, or any browser-accessible URL that the user might be editing. 

**Auto-refresh**: after the first `workspace_preview` call, subsequent writes to the same file refresh the preview automatically -- do not call preview again unless switching to a different file or changing mode.

Read `agency-workspaces` for full details on the write-then-preview pattern, `preview_url`, and all workspace tools.
