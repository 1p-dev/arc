<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/player-one-logo-white.svg">
  <img src="docs/images/player-one-logo-black.svg" alt="Player One" width="340">
</picture>
<br><br>

[![Checks](https://github.com/1p-dev/arc/actions/workflows/pr-check-public.yml/badge.svg?branch=main)](https://github.com/1p-dev/arc/actions/workflows/pr-check-public.yml)
[![Runtime image](https://img.shields.io/badge/ghcr.io-arc%2Fgateway-0f766e?logo=docker&logoColor=white)](https://github.com/1p-dev/arc/pkgs/container/arc%2Fgateway)
[![UI image](https://img.shields.io/badge/ghcr.io-arc%2Fui-0f766e?logo=docker&logoColor=white)](https://github.com/1p-dev/arc/pkgs/container/arc%2Fui)
[![Release](https://img.shields.io/github/v/tag/1p-dev/arc?filter=v*&label=release&color=0f766e)](https://github.com/1p-dev/arc/tags)
[![Node](https://img.shields.io/badge/node-%3E%3D22.19.0-339933?logo=node.js&logoColor=white)](.nvmrc)
[![Licence: Apache 2.0](https://img.shields.io/badge/licence-Apache%202.0-blue)](LICENSE)
[![Docs](https://img.shields.io/badge/docs-customer%20%26%20technical-6366f1)](https://docs.1p.dev/)

> **Arc, by Player One, is a self-hosted, memory-first agent harness:** a team of AI agents in your browser with a memory they save to and search, running on your own machine with the AI accounts you connect.

<!-- video: It remembers why -->

- **Memory in your own installation**: agents save notes to memory and recall them in later chats by meaning, and past chats are searchable by keyword. To index saved memory, Arc uses your chat model for summaries and an embedding provider you choose (Gemini, OpenRouter or your own Ollama) for vectors.
- **Your AI accounts, several at once**: connect subscriptions (ChatGPT, SuperGrok, GitHub Copilot) or API keys. For chats and scheduled runs, Arc moves to another ready account or fallback model on limits and provider errors.

<!-- video: Several AIs at once -->

- **Work that carries on without you**: agents run jobs and scheduled tasks, and bring their questions and approvals to one inbox.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/arc-inbox-dark.webp">
  <img src="docs/images/arc-inbox-light.webp" alt="In Arc, Maya places a bookshop reordering decision and its supporting figures into Alex's Inbox; Alex picks an option, and Maya writes the order list." width="1000">
</picture>
<p><sub>Maya puts a decision into Alex's Inbox, with the figures it rests on. He picks, and she writes the order list. Real screens from Arc 4.2.5. The bookshop and its figures are made up, the pointer is drawn, and the waits are cut, the longest 12 seconds.</sub></p>

The coding harnesses **Claude Code**, **Codex**, **Antigravity**, **Kimi Code**, **OpenCode** and **GitHub Copilot CLI** can work as Arc agents over ACP alongside Arc's own embedded runner, and you can describe repeatable processes (flows, early access) in plain English for Arc to compile and run.

## Install

1. **What you need:** a Mac, a Linux machine, or Windows with WSL2 (Ubuntu or another Linux distribution; tested with Ubuntu on Windows 11 with WSL already installed); at least 8 GB of memory and 15 GB of free disk space; Docker Engine 26.0 or later with Docker Compose 2.26 or later (the installer offers to set Docker up for you if it is missing: Docker Engine on Linux and WSL2, or Homebrew and Colima on macOS); an embedding provider for memory search, which is always installed with Arc (a Google Gemini API key, which has a free tier at [aistudio.google.com/apikey](https://aistudio.google.com/apikey), an OpenRouter key, or your own Ollama); and an AI provider account or API key to connect after signing in.
   Run one Arc per machine: the installer stops before changing anything if it finds one already there.
2. **Run one command** (on Windows, run it in the Ubuntu window, not in PowerShell: [how](deploy/README.md#windows-wsl2)):

   ```bash
   curl -fsSL https://1p.dev/install | bash
   ```

   The installer fetches the latest release, pins that exact version in `.env` (it never tracks `latest`), downloads that release and keeps only its `deploy/` files (no git required), generates your secrets, starts the stack and runs a smoke check. It sends no telemetry.
3. **Answer a few prompts:** where to install (default `~/arc`), your operator username (default `admin`), password and the address where you will open Arc (default `http://localhost:8080`), which embedding provider to use for memory search (Gemini, OpenRouter or Ollama), and whether to include optional real-time voice calls.
4. **Open Arc:** go to the address the installer prints (usually `http://localhost:8080`), sign in with your username and password, then open **Accounts** to connect an AI account (a subscription sign-in or an API key).
5. **Upgrade later:** at start and every 30 minutes a running installation fetches the signed update file from `updates.1p.dev` and, when there is a newer one, the model list from `models.1p.dev`. New versions of Arc and notices from 1p wait until you choose under **Admin → Installation → Runtime → Updates**; with **"Tell me first"** they arrive in your Inbox. New versions are also on [GitHub Releases](https://github.com/1p-dev/arc/releases) (to get notified there, open the [repository on GitHub](https://github.com/1p-dev/arc), click **Watch** > **Custom**, and select **Releases**). Arc never updates itself: run `./upgrade.sh <version>` in your install folder:

   ```bash
   cd ~/arc
   ./upgrade.sh <version>
   ```

   It shows the release notes and offers a full backup of Arc and Fold Community before upgrading. See [deploy/README.md](deploy/README.md#upgrading) for upgrade options and disk space requirements.

For manual Docker Compose setup, unattended installs, environment options, TLS or building from source, see [deploy/README.md](deploy/README.md).

## Why?

Having been a developer for a few decades, I had found myself struggling with way too many sessions in Claude Code, desperately trying to create orchestration patterns and skills to work around it all. My time wasn't spent coding anymore, it was now spent keeping the agents moving and on-task. The problem was memory, without it I was continually shunting agents to the next task, while confirming they knew the 'bigger picture'. So I developed Arc.

Handing every conversation to a closed system, and tethering ourselves to a company like OpenAI or Anthropic, felt dangerous. An assistant that forgets everything between conversations is useless, and the memory that builds up on one of the big sites is theirs, not yours.

What makes it perhaps worth your time is the way it integrates five separate stages of memory: collecting, classifying, curating, indexing and retrieving.

To do the kind of heavy enterprise work many of us require, agents need to understand the parts they've been asked to work on, but more importantly the parts they can't easily see. Using a simple memory store, or following call trees while grepping for files can leave agents with blind spots. We prompt around it: “don't forget to use the centralised helper for steering”. As systems grow, and businesses evolve - this all becomes unmanageable.

*And of course, for me to put that in the prompt, I've got to remember it myself.*

If you need to one-shot a game using the latest frontier model, that's one thing. If you want to maintain a product used by people, with thousands of product decisions, complex legal requirements, mature SOPs, while respecting infrastructure requirements over multiple deployments - that's quite another.

### How Engram and Fold work

There are two main components behind Arc: Engram & Fold. My agents are reminded periodically to take notes. A little while later, Engram organises and sorts those notes during 'sleep'. I tried using Claude Code and others to do this, but the wiring to get this done needs to be an essential and first-class part of the harness, otherwise things just get missed.

Engram then adapts each memory space to the type of work the agent is doing. To do this it first understands the shape of the memory space and works on it like any other agent, note by note it looks for the relationships. It may find a decision has been reversed, create an entry for that, and update older entries with the successor's reference.

Next, Fold indexes those notes. It also indexes the repositories and workspaces you connect, and links what belongs together. These all become what I've been calling Memory Spaces. Arc then lets agents search across conversations, tools, skills and memory spaces in one go.

Things that were needed that I couldn't find elsewhere:

1. Full journaling & memory save/recall in all sessions (any harness).
2. Agent-managed compaction strategies (single chat & long-horizon orchestration).
3. Pinning information to sessions (rules/directives/task lists - single chat/orchestration).
4. Intelligent routing, account pools, all with agentic management (agents make strategies to correctly use tokens/models over long periods of work - days).
5. Agents aware of resets/manual resets/token budgets on subs etc (so tokens aren't wasted, used wisely).
6. Deep third-party harness integration (Antigravity/Claude Code/Codex/Kimi etc) things like in-session triggers (needed for shunting agents towards using memory/saving memory etc) / inter-harness communications, unified harness tool sets for things like file management, memory etc. Basically normalising harness access via ACP.

### What it costs in tokens and training

- Tokens, a bit heavy on usage. Any serious orchestration (real/long-range tasking & journaling) has overhead.
- Models often become obsessed with dates and times. They'll happily pick a date for something they could do now, then sit there waiting for it. Frequently annoying.
- It still can drift, and in long-running sessions (weeks) drift compounds drift.
- If you're running 60+ sessions at once, all doing heavy coding work, you're going to need more than one computer. Most 3rd party harnesses tend to get resource hungry at those levels.

It's not as easy as 'Computer, do my job for me'. It requires training. Your repos would need AGENTS.md files that branch off into various 'dev skills' (it'll help with that if you've not got them yet). You'll also need to spend weeks observing and training each 'division' (think department) to make sure it doesn't blow a hole in your world.

## What it consists of

| Component | Location | Role |
|---|---|---|
| [Runtime](docs/technical/runtime/README.md) | `runtime/` | One Node process: agents and sessions, prompt assembly, skills, the tool registry and policy, model routing, messaging channels, the unified inbox, jobs and orchestration, Flowdown flows, scheduling, projects and workspaces, the vault client, and the WebSocket and HTTP surfaces every client uses |
| [Fold](docs/technical/memory/fold.md) and Qdrant | always deployed beside the runtime | The memory store: proto-holographic memory that extends semantic vector search with an auto-linked knowledge graph (file, semantic, model-suggested and commit links), ACT-R recall-strength decay, structured reconstruction of results under their parent document, and tree-sitter semantic chunking of code and prose. Qdrant is its vector store, summaries use the installation's own model accounts through the runtime's endpoint, and embeddings use the provider chosen at install |
| [Engram](docs/technical/memory/engram.md) | `runtime/src/engram/` | The memory curator: a reserved agent that classifies what agents write down, consolidates it into an interlinked graph of knowledge per Memory Space, keeps a four-tier recall index that follows use, records dated events with recaps, and heals its own structure under a supervised, circuit-broken scheduler |
| [Coding harnesses](docs/technical/subsystems/coding-harness.md) | `runtime/src/acp/harness-client/`, `runtime/src/canon/harnesses/` | Arc's Agent Client Protocol (ACP) client, harness definitions and account pools for running coding harnesses as Arc agents |
| [Web UI](docs/technical/ui/README.md) | `ui/` | A React and TypeScript single-page application served as a static bundle, talking to the runtime over one WebSocket |
| [Managed browser](docs/technical/subsystems/browser.md) | `runtime/src/browser/` | A Chromium the runtime launches and owns, driven by Playwright over the DevTools protocol: headless for routine automation, upgraded in place to a headed browser streamed into the web UI through noVNC when a person watches or signs in, with persistent named profiles bound per project |
| [Forge](docs/technical/subsystems/agents.md) | `runtime/src/agents/forge/`, `runtime/assets/templates/packs/` | Agent creation: one pipeline from a template pack, a written role or a synthesised one, with 77 bundled packs across 14 categories and a read-only catalogue in the web UI |
| [Flowdown](docs/technical/flowdown/README.md) | `runtime/src/flowdown/`, `runtime/assets/flowdown/` | The flow language: a Markdown source format, a linter, an entry-point schema, and the runtime library that compiled flows call back through |
| [Vault broker](docs/technical/subsystems/vault.md) | `services/vault/` | A Go binary that injects secrets into child processes over a Unix socket, so a credential can be used without entering a model's context |
| [Search indexer](docs/technical/memory/search.md) | `services/search-indexer/` | A full-text index (SQLite FTS5) over chats, jobs, agents, skills and workspace files, fed by the runtime |
| [Voice bot](docs/technical/subsystems/voice.md) | `services/voice-bot/` | A Python service that runs real-time voice calls against the same agents and memory as text |
| [Document toolchain](docs/technical/services/README.md) | `services/player-one-docs/` | The PDF and PowerPoint command line behind the document skills, installed in the runtime image |
| [Sandbox images](docs/technical/subsystems/sandbox.md) | `runtime/Dockerfile.sandbox*` | The containers agents run commands in, and the browser image for human-assisted sign-in |

A complete installation runs all of these. The runtime and the web UI ship as two container images built from one commit; the vault broker and the document toolchain travel inside the runtime image; the search indexer, Fold Community and Qdrant run alongside them as their own containers, and the voice bot is an optional Compose profile.

## What it does

- **Memory (always installed)**: Fold Community and Engram ship as part of every Arc installation alongside full-text search, giving agents and coding harnesses durable memory recalled by meaning from a proto-holographic knowledge graph. Engram curates what agents learn and keeps Memory Spaces healthy, and you can also connect external Fold accounts and repository memory spaces. [Memory](https://docs.1p.dev/parts/memory/), [Fold](https://docs.1p.dev/parts/fold/), [Engram](https://docs.1p.dev/parts/engram/)
- **Harness control**: run external coding harnesses as Arc agents over the Agent Client Protocol (ACP) with your connected accounts, harness pools, spending rules, read-only or write reach, live tool streaming and access to Arc's memory and MCP tools ([Build with it](https://docs.1p.dev/can-do/build-with-it/), [Coding harness](docs/technical/subsystems/coding-harness.md)):
  - **Claude Code**: a Claude API key (Claude subscription sign-in is not in the public release).
  - **Codex**: a ChatGPT sign-in or an OpenAI API key.
  - **Antigravity**: its own Google sign-in on a computer paired through Sidekick.
  - **Kimi Code**: a Kimi Code key, a Moonshot API key or any connected chat account once its model is set.
  - **OpenCode**: any connected chat account with a model chosen for it.
  - **GitHub Copilot CLI**: a GitHub Copilot sign-in (or token) or any connected chat account once its model is set.
- **Sidekick**: native companions that connect your computers and browsers to Arc behind locally enforced access levels (Off, Observe only, Change things, Full access). Released as signed desktop apps for Windows (10 and 11) and macOS (14+, notarised) with a chat side panel, screen observation and control, persistent shell and granted folders; as a Chromium browser extension (Chrome, Brave and Edge) with the side panel and gated page actions; and as a headless Linux service (`sidekickd`) for servers in place of SSH. [Sidekick](https://docs.1p.dev/parts/sidekick/), [Downloads](https://1p.dev/downloads/)
- **Unified Inbox**: one inbox across the sidebar, corner panel and mobile view gathering every question, approval, share request, vault request, notice and item waiting on others from agents, flows, jobs, schedules, webhooks and coding harnesses, with tag filters and notification modes (Current, Work, Home, Travelling, Away, Sleep or custom) routing alerts across in-app and connected channels. [Channels and communication](docs/technical/subsystems/channels.md)
- **Any AI provider, several at once**: connect as many accounts and providers as you like (subscription sign-ins or API keys) and every turn is routed across them with failover between accounts and models. Nothing is tied to one vendor. [Models](https://docs.1p.dev/parts/models/)
- **Advanced routing**: send particular kinds of work to particular models and providers, from named scenarios such as coordination, job workers, coding, research and voice calls, with effort levels per model and a simulator that answers "which model would take this?" before anything is sent. [Models](https://docs.1p.dev/parts/models/)
- **Flows**: processes you write in plain English that compile into hybrid programmes, where deterministic code runs as one with a language model and has access to your agents and LLMs. A flow runs the same way every time and pauses for your approval where you ask. [Flows](https://docs.1p.dev/parts/flows/)
- **A team of agents**, not one chatbot: a main assistant, a general worker, a coordinator and a gallery of specialists, with jobs that put several of them on one piece of work. [Agents](https://docs.1p.dev/parts/agents/), [Jobs](https://docs.1p.dev/parts/jobs/)
- **Projects and workspaces**: organise chats, agents, flows, jobs, schedules, shared workspaces (with optional Google Drive, Dropbox, OneDrive and Box sync) and inherited Memory Spaces into hierarchical projects up to three levels deep. [Projects](https://docs.1p.dev/parts/projects/), [Workspaces](https://docs.1p.dev/parts/workspaces/)
- **A vault and sandboxing**: a credential broker that holds secrets out of the agents' sight, Linux-user sandboxes with a fixed tool floor for agents that face the public, and optional Docker container sandboxes for trusted agents' shell commands. [Vault and sandboxing](https://docs.1p.dev/parts/vault/)
- **Skills, tools and MCP**: ready-made skills for the services you already use, tools agents load on demand, external MCP servers and Arc's own MCP server for coding harnesses and external clients. [Skills](https://docs.1p.dev/parts/skills/), [MCP](https://docs.1p.dev/parts/mcp/)
- **Also included**: [The Forge](https://docs.1p.dev/parts/forge/) (77 ready-made specialist packs across 14 categories), [scheduled tasks, watchers and webhooks](https://docs.1p.dev/parts/scheduled-tasks-and-watchers/), a managed Playwright and noVNC [browser](https://docs.1p.dev/parts/browser/), [Arc apps](docs/technical/subsystems/apps.md) and a [preview pane](https://docs.1p.dev/parts/preview-pane/), a [document toolchain](https://docs.1p.dev/can-do/make-things/), [channels](https://docs.1p.dev/parts/channels/) (Telegram, WhatsApp, Slack, Discord, email and 15 other bundled extensions), and [voice and telephony](https://docs.1p.dev/parts/voice/).

Each installation is your own, with its own state, connected AI accounts and data. Arc is provider-agnostic: it connects the AI accounts you give it (subscription sign-ins or API keys) and routes every turn through a catalogue-driven router with failover across accounts and models.

## Documentation

- [Using Arc](https://docs.1p.dev/): what Arc does and how to work with it, for the people who run a business on it.
- [Technical documentation](docs/technical/README.md): architecture, the runtime, each subsystem, Flowdown, the memory stack, generated reference pages, and how to develop, test and operate an installation.

Reference pages are generated from the source tree: [RPC methods](docs/technical/reference/rpc-methods.md), [tools and toolsets](docs/technical/reference/tools.md), [configuration keys](docs/technical/reference/configuration.md), [environment variables](docs/technical/reference/environment.md), [UI routes](docs/technical/reference/ui-routes.md) and [Flowdown lint rules](docs/technical/reference/flowdown-lint-rules.md).

## Getting started

- Install a complete installation with Docker Compose: [deploy/README.md](deploy/README.md) and [Self-hosting](docs/technical/operate/self-hosting.md). The runtime, the web UI, the search indexer, and Fold Community with Qdrant come up from one compose file; the voice bot is an optional profile.
- Build and run from a checkout: [Setting up a development environment](docs/technical/develop/setup.md). Node 22.19 or later and pnpm 10.23 for the runtime, npm for the UI, Docker for the container route and the sandbox images.
- Build the images and understand a release: [Building and releasing](docs/technical/develop/build.md).
- Run an installation: [Operating Arc](docs/technical/operate/README.md), including [the search stack](docs/technical/operate/search.md), [providers](docs/technical/operate/providers.md) and [health](docs/technical/operate/health.md).
- Call the models an installation has connected from your own software: [The LLM endpoint](docs/technical/reference/llm-endpoint.md).

## Contributing and security

[CONTRIBUTING.md](CONTRIBUTING.md) says what to open where, what is and is not accepted, and how to become a maintainer. [Conventions and contributing](docs/technical/develop/contributing.md) covers the toolchain, the tests a change must run, path-scoped staging and the guards that keep a running installation safe, and [Testing](docs/technical/develop/testing.md) covers the test tiers.

[SECURITY.md](SECURITY.md) describes the trust model, the boundaries the project relies on, what counts as a vulnerability, how to report one privately, and what an operator must do to run an installation safely.

## Licence

The Player One name and logo are trademarks of Player One and are not covered by the Apache License 2.0, which says so itself (section 6). [TRADEMARKS.md](TRADEMARKS.md) sets out what you may do with them without asking, and what needs permission.

Arc is its own project and tracks no upstream. [Heritage](docs/technical/heritage.md) tells the story.

PR and issue numbers in commit messages before this repository became public refer to the private repository its history was imported from.

Every agent turn executes on an embedded, reduced and modified build of the [Pi](https://github.com/earendil-works/pi) coding agent: Pi's agent loop and tools, with Arc's own routing, failover, compaction, tool policy and session storage in place of Pi's. Arc is released under the Apache License 2.0 (`LICENSE`). Code derived from other open-source projects keeps its original licence and copyright notices, which travel with the code, and Pi is credited in `NOTICE`. [Licensing](docs/technical/licensing.md) records what each part of the repository declares and the third-party components worth knowing about.
