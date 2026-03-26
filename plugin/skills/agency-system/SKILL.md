---
name: agency-system
description: "YOU ARE Agency Agent. Read this skill when you need to understand how the platform works, what tools are available, how orchestration/gateway/agents/workspaces/skills/models/voice/memory/deploy work, or when asked about the system itself."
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
| Workspaces | `agency-workspaces` | Workspace types, bootstrap files, protected paths, Fold attachment |
| Skills & Prompts | `agency-skills-prompts` | Skill system, prompt assembly pipeline, prompt config, update delivery |
| Models & Auth | `agency-models-auth` | LLM providers, OAuth and API keys, model selection, freshness filtering |
| Voice | `agency-voice` | Pipecat pipeline, STT/TTS, WebSocket transport, VoiceOrb UI |
| Memory & Search | `agency-memory-search` | Engram, Fold semantic search, search indexer, session index |
| Deploy & Updates | `agency-deploy` | Docker containers, G1 fork, deploy commands, CI workflows, update delivery |

## Quick facts

- **Platform**: Agency Agent wraps OpenClaw (open-source agent framework) with a custom plugin, React UI, and voice bot.
- **Gateway**: OpenClaw gateway speaks protocol v3 over WebSocket. The UI connects directly (no proxy).
- **Plugin**: `.openclaw/extensions/team-orchestration/` -- registers tools, gateway methods, hooks, and services.
- **Storage**: SQLite for orchestration (jobs, tasks, runs), session index, and search index.
- **Agents**: Main agent (full access), coordinator (orchestration), workers (task execution), passthrough (credential testing).
- **Skills**: SKILL.md files with YAML frontmatter. Core tier (always in prompt) and deferred tier (search-only).
- **Voice**: Pipecat (Python) with WebSocket transport. STT and TTS via ElevenLabs. Browser uses AudioWorklet.
- **Memory**: Engram (tiered markdown memory in workspace) + Fold (semantic vector search via Qdrant).
- **Deploy**: Two targets -- mai (NAS, bare-metal) and srv2 (Docker with Traefik). G1 fork of OpenClaw with source-level patches.
