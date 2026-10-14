---
name: player-one-architecture
description: "High-level picture of Player One for the user -- what the platform consists of (chat, workspaces, agents, memory, voice, flows), how the parts fit together, and what you can build by combining them."
metadata:
  player-one:
    emoji: "🏗️"
disable-model-invocation: true
---

# Player One at a glance

Player One is a multi-agent platform. It gives the user a chat window, a team of named agents, a set of workspaces to work inside, tabs beside the chat, a persistent memory, and a programmable flow language that can run scheduled or event-driven processes. All of this is wrapped in a single web UI.

## The pieces a user sees

- **Chat** — conversation with an agent (or multiple agents in sequence). Default entry point.
- **Agents** — named personas (a main assistant and a general worker to start, plus specialists such as a coder, researcher, designer or writer forged from the gallery). Each has its own strengths, tool profile, and workspace. New agents can be forged on demand.
- **Workspaces** — named folders agents can read, write, and live-preview from. Can be attached to local paths, cloud storage, or built-in sandbox areas.
- **Tabs beside the chat** — tabs that show documents, folders, sites, the managed browser and flows live. Use it for collaborative editing, previewing sites while you build them, or showing a dashboard you are generating.
- **Voice** — real-time voice conversations with agents. Same brains, different transport.
- **Memory:** durable knowledge lives in Memory Spaces. Engram organises it during sleep, while Fold and the full-text index make it searchable across sessions.
- **Flows** — Flowdown processes. Repeatable, auditable work starts as readable markdown, compiles into executable artifacts, and runs on demand, on a schedule, or in response to provider events.
- **Jobs** — orchestrated multi-agent work. A coordinator plans, workers execute, the operator approves gates.
- **Triggers and providers** — approved watchers that notice schedules, emails, webhooks, files, APIs, queues, or other external changes and start accepted flow builds.
- **Communication** — reach the operator via Telegram, Slack, WhatsApp, email, Discord, Signal, iMessage, LINE, or in-app.
- **Cards** — choices, confirmations, forms and results the agent shows in the chat; a form collects structured input mid-run.

## How the pieces compose (creative combinations)

The platform is most powerful when you stack features. A few patterns:

### Author + preview + edit together
Open a document, site, or report in a tab beside the chat (the `panels` tool), edit it in chat, have the tab auto-refresh on every write. Good for letters, articles, pitch decks rendered as HTML, live dashboards, collaborative outline work.

### Flow + trigger + operator channel
Write a Flowdown flow with a plain-English `## Trigger`, compile and accept the build, then connect an approved provider that starts it when the schedule or external event happens. The flow does its work and pings the operator through a configured channel (Telegram, Slack, email) at the end. Good for morning briefings, nightly summaries, and monitoring external state.

### Job + coordinator + workers + plan.md
Ask the agent you are chatting with for something big ("build me a landing page for X, with hero, features, and pricing"). It creates a job; the coordinator plans runs and tasks, delegates to the coder, the designer and the writer, and keeps `plan.md` updated. The operator watches progress, approves gates, intervenes if needed.

### Sandbox + Agent Forge + custom skill
Forge a new agent with a focused role and a tight tool profile. Attach a handful of skills. Drop them in their own workspace / security group so they can't see credentials they don't need. Great for customer-facing assistants where scope must be strict.

### Memory + learning + context search
Agents can save what they learn to the memory layer. Future sessions automatically find those memories via `context_search`, which fans out to Fold semantic search, full-text search, and skill stemming in one call. Teach once, know forever.

### Flow + form card + vault
Inside a flow, collect structured input with a `form` card (text / choice / multi-choice / confirm / secret / key-value). The browser sends secrets directly to the vault. Durable assignment lets the runtime prepare exact broker bindings for flow artefacts, so neither the model nor the generated process receives plaintext; temporary items and sessions retain their own expiry.

### Voice + flow handoff
Ask the agent to do something over voice; it spawns a flow to handle the long-running work in the background and reads the outcome back to you when it's done.

## What makes this platform different

1. **Operator-in-the-loop by default.** Agents ask, approve, and notify through channels that already reach you. No separate inbox to check.
2. **Flows are writable processes, not black boxes.** A flow is a markdown file. You can read it, edit it, lint it, visualise it, compile it, and inspect the accepted build that ran.
3. **Memory survives sessions.** Memory Spaces preserve durable knowledge and are indexed, so the agent does not have to relearn the same things every time.
4. **Sandboxing is first-class.** Agents have tool profiles, security groups, and workspace scoping. Creating a trustworthy agent is a matter of choosing the right defaults.
5. **Preview is collaborative, not just a render.** Writes to the previewed file auto-refresh; the agent edits, you react, it edits again.

## Where to go from here

If you are answering a user question and need depth on a specific subsystem, read the right child skill:

- Agents and Forge → `player-one-agents`
- Jobs / coordinator / tasks → `player-one-orchestration`
- Workspaces + showing files in tabs → `player-one-workspaces`
- Tabs beside the chat → `panels`
- Skills and prompt assembly → `player-one-skills-prompts`
- Memory + search → `player-one-memory-search`
- Unified search tool → `player-one-context-search`
- Models and auth → `player-one-models-auth`
- Voice chat → `player-one-voice`
- Flowdown (readable source, compiler, runs, triggers, providers, UI) → `player-one-flows`
- Runtime RPCs that the UI uses → `player-one-gateway`
- Deploy / release at a high level → `player-one-deploy`
