<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/player-one-logo-white.svg">
  <img src="docs/images/player-one-logo-black.svg" alt="Player One" width="340">
</picture>
<br><br>

[![Checks](https://github.com/1p-dev/arc/actions/workflows/pr-check-public.yml/badge.svg?branch=main)](https://github.com/1p-dev/arc/actions/workflows/pr-check-public.yml)
[![Runtime image](https://img.shields.io/github/actions/workflow/status/1p-dev/arc/gateway-build.yml?event=push&label=runtime%20image)](https://github.com/1p-dev/arc/actions/workflows/gateway-build.yml)
[![UI image](https://img.shields.io/github/actions/workflow/status/1p-dev/arc/ui-build.yml?event=push&label=ui%20image)](https://github.com/1p-dev/arc/actions/workflows/ui-build.yml)
[![Release](https://img.shields.io/github/v/tag/1p-dev/arc?filter=v*&label=release&color=0f766e)](https://github.com/1p-dev/arc/tags)
[![Node](https://img.shields.io/badge/node-%3E%3D22.19.0-339933?logo=node.js&logoColor=white)](.nvmrc)
[![Licence: Apache 2.0](https://img.shields.io/badge/licence-Apache%202.0-blue)](LICENSE)
[![Docs](https://img.shields.io/badge/docs-customer%20%26%20technical-6366f1)](https://docs.1p.dev/)

> Player One is a UI-first self-hosted agentic platform based on proto-holographic memory. Its self-healing, self-learning runtime turns language models into a working team of agents with durable memory, tools, skills, channels and scheduled work. It also runs flows: processes you write in plain English that compile into a new class of hybrid programme, where deterministic code runs as one with a language model and has access to your agents and LLMs.

## Quick start

Install Arc (with optional Fold Community memory) on Linux, macOS, or Windows (WSL2) with one command:

```bash
curl -fsSL https://raw.githubusercontent.com/1p-dev/arc/v4.1.0/deploy/install.sh | bash
```

Replace `v4.1.0` with the latest tag on the [Releases](https://github.com/1p-dev/arc/releases) page. The installer pins that exact version and never follows `latest`.

What it does:

- Checks memory (8 GB or more) and free disk space first.
- Offers to install Docker (or Homebrew and Colima on macOS) if it is missing, asking before it installs anything.
- Downloads only the `deploy/` files for that release (no git required), asks for your sign-in details, address, and optional services (Fold Community semantic memory and voice calls), generates your secrets, starts the stack, and runs a smoke check.
- Sends no telemetry.

To upgrade later to a newer release (with a backup offered first):

```bash
cd ~/arc
./upgrade.sh v4.2.0
```

Prefer to configure Docker Compose by hand, or build from source? See [deploy/README.md](deploy/README.md) for the manual five-step setup.

## Why?

We needed it ourselves, for our friends and family. 90% of people can't (or don't want to) use a terminal; Player One puts the power of an agent harness in everyone's hands, as a web app. We've been battle-testing it with hundreds of customers since March 2026.

Another reason was trust. Handing every conversation to a closed system, and tethering ourselves to a company like OpenAI or Anthropic, felt dangerous. We wanted the same features they offer on their sites, with the freedom of owning our data, chats, jobs and projects, and without the mess of switching between them and finding half our history in one place and half in the other.

And then there was memory. An assistant that forgets everything between conversations is useless, and the memory that builds up on one of the big sites is theirs, not yours: if AGI arrives one day, everything you have taught it will need exporting, and that will probably not be possible. So from the start Player One has run on Fold, our memory store, which remembers by meaning, and on Engram, the curator that organises what agents learn and keeps that memory healthy. Both were built because the systems that did this well were becoming closed, and we wanted the opposite.

## What it does

- **Memory**: advanced context retrieval through Fold and Engram, a novel memory system that adapts to how your memory is used and recalls from a proto-holographic space. Agents use it natively, and can recall any job, discussion, note, reminder or document from any angle. [Memory](https://docs.1p.dev/parts/memory/), [Fold](https://docs.1p.dev/parts/fold/), [Engram](https://docs.1p.dev/parts/engram/)
- **Any AI provider, several at once**: connect as many accounts and providers as you like, subscription sign-ins or API keys, and every turn is routed across them with failover between accounts and models. Nothing is tied to one vendor. [Models](https://docs.1p.dev/parts/models/)
- **Advanced routing**: send particular kinds of work to particular models and providers, from named scenarios such as coordination, job workers, coding, research and voice calls, with effort levels per model and a simulator that answers "which model would take this?" before anything is sent. [Models](https://docs.1p.dev/parts/models/)
- **Flows**: processes you write in plain English that compile into a new class of hybrid programme, where deterministic code runs as one with a language model and has access to your agents and LLMs. A flow runs the same way every time and pauses for your approval where you ask. [Flows](https://docs.1p.dev/parts/flows/)
- **A team of agents**, not one chatbot: a main assistant, a general worker, a coordinator and a gallery of specialists, with jobs that put several of them on one piece of work. [Agents](https://docs.1p.dev/parts/agents/), [Jobs](https://docs.1p.dev/parts/jobs/)
- **The Forge**: a catalogue of 77 ready-made specialists ready to activate. Customise them, create entirely new ones, and sandbox the ones that face your customers. [The Forge](https://docs.1p.dev/parts/forge/)
- **A real browser**: a Chromium of its own, driven by Playwright, headless for routine work and streamed live into the web UI through noVNC when you want to watch or take over. Logins are yours to type, in the same window, and are remembered in named profiles. [The browser](https://docs.1p.dev/parts/browser/)
- **Scheduled work, watchers and webhooks**, so things happen while nobody is at the desk. [Scheduled tasks and watchers](https://docs.1p.dev/parts/scheduled-tasks-and-watchers/)
- **A vault** that holds every secret out of the agents' sight, and sandboxes for agents that face the public. [Vault and sandboxing](https://docs.1p.dev/parts/vault/)
- **Machines and networks**: over SSH an agent repairs a computer, installs and connects a server, keeps a router configured or talks to a board or sensor. [Let it see and act](https://docs.1p.dev/can-do/let-it-see-and-act/)
- **A preview pane beside the chat**, where documents, web pages and the browser appear as they are made. [The preview pane](https://docs.1p.dev/parts/preview-pane/)
- **Documents**: reports, letters, spreadsheets, presentations and PDFs, built by a document toolchain rather than pasted as text. [Make things](https://docs.1p.dev/can-do/make-things/)
- **Channels**: Telegram, WhatsApp, Slack, Discord, email and others, reaching the same agents with the same memory. [Channels](https://docs.1p.dev/parts/channels/)
- **Voice and telephony**: voice messages, spoken replies and live calls in the browser, and a real telephone number for any agent. It answers inbound calls and places outbound ones through a telephony provider, with every call transcribed into the chat as it happens. [Voice](https://docs.1p.dev/parts/voice/)
- **Skills and tools**: a catalogue of ready-made skills for the services you already use, tools agents install for themselves, and MCP servers. [Skills](https://docs.1p.dev/parts/skills/)

Each installation is a customer's own, with its own state, its own connected AI accounts and its own data.

Player One is provider-agnostic. An installation connects the AI accounts it is given, whether subscription sign-ins or API keys, and routes every turn through a catalogue-driven router with failover across accounts and models. Nothing in the platform is tied to one model vendor.

## What it consists of

| Component | Location | Role |
|---|---|---|
| [Runtime](docs/technical/runtime/README.md) | `runtime/` | One Node process: agents and sessions, prompt assembly, skills, the tool registry and policy, model routing, messaging channels, jobs and orchestration, Flowdown flows, scheduling, projects and workspaces, the vault client, and the WebSocket and HTTP surfaces every client uses |
| [Fold](docs/technical/memory/fold.md) and Qdrant | deployed beside the runtime | The memory store: an experimental form of proto-holographic memory that extends semantic vector search with an auto-linked knowledge graph (file, semantic, model-suggested and commit links), ACT-R recall-strength decay, structured reconstruction of results under their parent document, and tree-sitter semantic chunking of code and prose. Qdrant is its vector store, and it uses the installation's own model accounts through the runtime's endpoint |
| [Engram](docs/technical/memory/engram.md) | `runtime/src/engram/` | The memory curator: a reserved agent that classifies what agents write down, consolidates it into an interlinked graph of knowledge per Memory Space, keeps a four-tier recall index that follows use, records dated events with recaps, and heals its own structure under a supervised, circuit-broken scheduler |
| [Web UI](docs/technical/ui/README.md) | `ui/` | A React and TypeScript single-page application served as a static bundle, talking to the runtime over one WebSocket |
| [Managed browser](docs/technical/subsystems/browser.md) | `runtime/src/browser/` | A Chromium the runtime launches and owns, driven by Playwright over the DevTools protocol: headless for routine automation, upgraded in place to a headed browser streamed into the web UI through noVNC when a person watches or signs in, with persistent named profiles bound per project |
| [Forge](docs/technical/subsystems/agents.md) | `runtime/src/agents/forge/`, `runtime/assets/templates/packs/` | Agent creation: one pipeline from a template pack, a written role or a synthesised one, with 77 bundled packs across 13 categories and a read-only catalogue in the web UI |
| [Flowdown](docs/technical/flowdown/README.md) | `runtime/src/flowdown/`, `runtime/assets/flowdown/` | The flow language: a Markdown source format, a linter, an entry-point schema, and the runtime library that compiled flows call back through |
| [Vault broker](docs/technical/subsystems/vault.md) | `services/vault/` | A Go binary that injects secrets into child processes over a Unix socket, so a credential can be used without entering a model's context |
| [Search indexer](docs/technical/memory/search.md) | `services/search-indexer/` | A full-text index (SQLite FTS5) over chats, jobs, agents, skills and workspace files, fed by the runtime |
| [Voice bot](docs/technical/subsystems/voice.md) | `services/voice-bot/` | A Python service that runs real-time voice calls against the same agents and memory as text |
| [Document toolchain](docs/technical/services/README.md) | `services/player-one-docs/` | The PDF and PowerPoint command line behind the document skills, installed in the runtime image |
| [Sandbox images](docs/technical/subsystems/sandbox.md) | `runtime/Dockerfile.sandbox*` | The containers agents run commands in, and the browser image for human-assisted sign-in |

A complete installation runs all of these. The runtime and the web UI ship as two container images built from one commit; the vault broker and the document toolchain travel inside the runtime image; the voice bot, the search indexer, Fold and Qdrant run as their own containers.

## Documentation

- [Using Player One](https://docs.1p.dev/): what the platform does and how to work with it, for the people who run a business on it. The source lives in the `1p-dev/1p.dev` repository, under `docs/` on the `ops/site-restructure` branch, not in this one.
- [Technical documentation](docs/technical/README.md): architecture, the runtime, each subsystem, Flowdown, the memory stack, generated reference pages, and how to develop, test and operate an installation.

Reference pages are generated from the source tree: [RPC methods](docs/technical/reference/rpc-methods.md), [tools and toolsets](docs/technical/reference/tools.md), [configuration keys](docs/technical/reference/configuration.md), [environment variables](docs/technical/reference/environment.md), [UI routes](docs/technical/reference/ui-routes.md) and [Flowdown lint rules](docs/technical/reference/flowdown-lint-rules.md).

## Getting started

- Install a complete installation with Docker Compose: [Self-hosting](docs/technical/operate/self-hosting.md). The runtime, the web UI, the search indexer, and Fold with Qdrant come up from one compose file; the voice bot follows.
- Build and run from a checkout: [Setting up a development environment](docs/technical/develop/setup.md). Node 22.19 or later and pnpm 10.23 for the runtime, npm for the UI, Docker for the container route and the sandbox images.
- Build the images and understand a release: [Building and releasing](docs/technical/develop/build.md).
- Run an installation: [Operating Player One](docs/technical/operate/README.md), including [the search stack](docs/technical/operate/search.md), [providers](docs/technical/operate/providers.md) and [health](docs/technical/operate/health.md).
- Call the models an installation has connected from your own software: [The LLM endpoint](docs/technical/reference/llm-endpoint.md).

## Contributing and security

[CONTRIBUTING.md](CONTRIBUTING.md) says what to open where, what is and is not accepted, and how to become a maintainer. [Conventions and contributing](docs/technical/develop/contributing.md) covers the toolchain, the tests a change must run, path-scoped staging and the guards that keep a running installation safe, and [Testing](docs/technical/develop/testing.md) covers the test tiers.

[SECURITY.md](SECURITY.md) describes the trust model, the boundaries the project relies on, what counts as a vulnerability, how to report one privately, and what an operator must do to run an installation safely.

## Licence

The Player One name and logo are trademarks of Player One and are not covered by the Apache License 2.0, which says so itself (section 6). [TRADEMARKS.md](TRADEMARKS.md) sets out what you may do with them without asking, and what needs permission.

Player One is its own project and tracks no upstream. [Heritage](docs/technical/heritage.md) tells the story.

Every agent turn executes on an embedded, reduced and modified build of the [Pi](https://github.com/earendil-works/pi) coding agent: Pi's agent loop and tools, with Player One's own routing, failover, compaction, tool policy and session storage in place of Pi's. Player One is released under the Apache License 2.0 (`LICENSE`). Code derived from other open-source projects keeps its original licence and copyright notices, which travel with the code, and Pi is credited in `NOTICE`. [Licensing](docs/technical/licensing.md) records what each part of the repository declares and the third-party components worth knowing about.
