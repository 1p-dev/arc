---
name: agency-architecture
description: "System architecture overview: repo layout, component map, how UI/gateway/plugin/voice-bot connect."
metadata:
  openclaw:
    emoji: "🏗️"
disable-model-invocation: true
---

# Agency Agent Architecture

Agency Agent is a multi-agent platform built on top of OpenClaw (open-source agent framework). It adds job orchestration, a React UI, voice chat, and workspace management via a plugin that runs inside the OpenClaw gateway.

## Repository layout

```
agency-agent/
├── ui/                    # React/TypeScript front-end (Vite, shadcn/ui, Tailwind)
├── openclaw/              # Git submodule -> openclaw/openclaw (reference only, DO NOT MODIFY)
├── plugin/                # OpenClaw workspace plugin (TypeScript, loaded by jiti)
│   ├── index.ts           # Plugin entry point (hooks, tools, gateway methods, services)
│   ├── src/               # Source modules (orchestration, agents, workspaces, skills, etc.)
│   ├── skills/            # Core and deferred skills (SKILL.md files)
│   ├── skill-data/        # Child skills (not auto-discovered by OpenClaw scanner)
│   ├── prompts/           # System prompt templates (coordinator, workers)
│   ├── workspace-templates/ # Bootstrap file templates per role (main, coordinator, worker)
│   ├── updates/           # Markdown-based update delivery files
│   ├── assets/            # Agent avatars
│   └── docs/              # Internal documentation
├── voice-bot/             # Python Pipecat voice pipeline (STT -> LLM -> TTS)
├── search-indexer/        # TypeScript service for full-text search (SQLite FTS5)
├── tests/                 # E2E and agent tests (vitest)
├── openclaw-test/         # Test framework library
├── planning/              # Design docs and architecture sketches
├── engram/                # Project memory (tiered markdown system)
├── deploy/                # Docker Compose, Dockerfiles, deployment configs
├── .local/                # Git-ignored local config (servers, credentials)
└── AGENTS.md              # Agent instructions (read at session start)
```

## Component map

### OpenClaw Gateway (the core)

The OpenClaw gateway is the runtime. It manages agent sessions, LLM calls, tool execution, and the WebSocket protocol. The G1 fork (`agency-agent/openclaw`, `g1` branch) adds source-level patches for features not yet upstream.

- Speaks **protocol v3** over WebSocket
- Manages agent lifecycle, sessions, and message history
- Routes LLM calls through configured model providers
- Loads plugins from `.openclaw/extensions/`

### Plugin (the brain)

Located at `.openclaw/extensions/team-orchestration/` (symlinked from `plugin/`). Loaded by jiti (TypeScript, no build step in dev). The plugin uses the OpenClaw plugin API:

- `registerTool()` -- injects tools into agent sessions (~30 tools)
- `registerGatewayMethod()` -- exposes RPC methods the UI calls over WebSocket (~60 methods)
- `registerService()` -- background orchestration service
- `registerHook()` -- intercepts agent lifecycle events (bootstrap, prompt build, LLM input)
- `registerHttpHandler()` -- serves the jobs UI at `/__jobs__/`

**Storage**: SQLite database at `~/.openclaw/jobs/orchestration.db` (6 tables: jobs, tasks, runs, activities, messages, meta). Uses `node:sqlite` (Node 22+ `DatabaseSync` API).

### UI (the face)

React SPA built with Vite, shadcn/ui, and Tailwind. Connects directly to the OpenClaw gateway via WebSocket (no proxy layer). Key layers:

1. **Gateway layer** (`ui/src/gateway/`) -- WebSocket client, types, settings, store, hooks
2. **Monitor layer** (`ui/src/monitors/`) -- reactive data fetching for agents, skills
3. **Setup gate** -- blocks UI until gateway connection + auth is established
4. **Session management** (`SessionContext`) -- chat sessions, message routing
5. **Agent runtime** (`AgentRuntimeProvider`) -- adapts gateway messages to assistant-ui format

### Voice Bot (the voice)

Python process running Pipecat pipeline. Separate container/process from the gateway. Communicates with the gateway via HTTP (voice session management) and with the browser via WebSocket (audio streaming with protobuf frames).

- **Transport**: WebSocket (`FastAPIWebsocketTransport` + `ProtobufFrameSerializer`)
- **Pipeline**: transport.input -> STT -> LLM -> TTS -> transport.output
- **STT/TTS**: ElevenLabs (credentials resolved dynamically per session)

### Search Indexer

Standalone TypeScript service that indexes sessions, jobs, tasks, workspaces, agents, and skills into SQLite FTS5 for full-text search. Listens for domain events from the gateway. Queries in ~30ms.

## How they connect

```
Browser (React SPA)
  │
  ├── WebSocket (protocol v3) ──> OpenClaw Gateway
  │                                  ├── Plugin (tools, hooks, services)
  │                                  ├── Agent Sessions (LLM calls)
  │                                  └── SQLite (orchestration DB)
  │
  └── WebSocket (protobuf) ──────> Voice Bot (Pipecat)
                                     ├── HTTP ──> Gateway (voice session mgmt)
                                     ├── STT (ElevenLabs)
                                     ├── LLM (via OpenClaw session)
                                     └── TTS (ElevenLabs)

Search Indexer ──> SQLite FTS5
  └── Domain events from Gateway
```

## Key files

- `plugin/index.ts` -- plugin entry; all hooks, tools, services, gateway methods
- `ui/src/gateway/client.ts` -- WebSocket client connecting to OpenClaw
- `ui/src/contexts/SessionContext.tsx` -- chat session management
- `ui/src/components/assistant-ui/AgentRuntimeProvider.tsx` -- message adapter
- `voice-bot/src/voice_bot/bot.py` -- Pipecat pipeline implementation
- `search-indexer/src/index.ts` -- search indexer entry point
- `AGENTS.md` -- agent instructions, repo layout, rules
