# Memory (Work)

Optional overview of Player One development memory in `engram/`. Durable records live in the linked concept, event and inbox notes and are recalled through Fold.

Read this file only when a high-level index helps. It is not required at session start, before replies or after context compaction. If it is absent, search Fold normally.

---

## Core

Key architecture decisions and durable rules that shape ongoing work across the repository.

- [Player One runtime origin and compatibility](concepts/workflows/runtime-fork.md) -- Owned source-built runtime under `runtime/`, current build model and compatibility boundary.
- [Gateway readiness and event-loop safety](concepts/workflows/gateway-readiness-and-event-loop-safety.md) -- Bounded I/O, startup readiness, lock hygiene and concurrency rules.
- [Config write transaction](concepts/projects/config-write-transaction.md) -- Single writer path for `1p.json`, labelled writers, and write-stall and conflict rules.
- [Legacy names: read old, write new](concepts/decisions/legacy-names-read-old-write-new.md) -- Call-boundary normalisation shims for pre-rename spellings in stored user data.
- [Persistent instruction scopes](concepts/decisions/persistent-instruction-scopes.md) -- Site, Project and agent instruction ordering, paths and isolation.
- [Prompt config system](concepts/decisions/prompt-config-system.md) -- Per-agent prompt configuration, hooks, roles and force-loaded skills.
- [Tiered tools visibility](concepts/decisions/tiered-tools-visibility.md) -- Force-loaded, hinted and discoverable tool tiers plus session-scoped owner authority.
- [Tool policy layering](concepts/tools/tool-policy-layering.md) -- Precedence across policy layers, floors and allowlists, and [tool argument checks](concepts/tools/tool-argument-checks.md).
- [Workspace plugin gotchas](concepts/problems/workspace-plugin-gotchas.md) -- Plugin schema, loading, policy, restart and SDK traps.

## Runtime and orchestration

- [Session input delivery](concepts/projects/session-input-delivery.md) -- Durable typed delivery, steer modes, restart recovery and callbacks.
- [Mid-turn steering](concepts/decisions/mid-turn-steering.md) -- Single-transcript-writer rule, steering closure and origin checks.
- [Session index](concepts/projects/session-index.md) -- Session metadata, counts, pagination, pins and lifecycle updates.
- [Coordinator-owned task lifecycle](concepts/decisions/coordinator-lifecycle.md) -- Claim, spawn, completion, resume and workspace-link rules.
- [Team orchestration data model](concepts/decisions/team-orchestration-data-model.md) -- Team, task, activity, artefact and mailbox records.
- [Flowdown compiler runtime model](concepts/decisions/flowdown-compiler-runtime-model.md) -- Compile/run boundary, dispatch permits, Project binding and readiness checks.
- [Scheduling and webhooks](concepts/projects/scheduling-and-webhooks.md) -- Cron jobs, timers, Sentry, and gateway-owned webhook ingress.
- [Gateway maintenance scheduler](concepts/projects/gateway-maintenance-scheduler.md) -- Background upkeep tasks, controls and failure handling.
- [Memory systems](concepts/projects/memory-systems.md) -- Memory Space contract, layout and curation, alongside the [memory framework](concepts/decisions/memory-framework.md).
- [Projects](concepts/projects/projects.md) -- Project boundaries, default workspaces and context access.

## Surfaces, integrations and tools

- [UI shell rework rulings](concepts/decisions/ui-shell-rework-rulings.md) -- Floating controls, responsive phone bands and navigation drawer decisions.
- [UI cards teaching and steering](concepts/projects/ui-cards-teaching-and-steering.md) -- Agent-drawn cards in chat, recipe selection and fluency harness.
- [Voice pipeline architecture](concepts/projects/voice-pipeline.md) -- Voice interruption, VAD, TTS, transcripts, routing and lifecycle.
- [Channel buttons and presses](concepts/projects/channel-buttons-and-presses.md) -- Slack and Discord buttons that answer operator questions and approvals.
- [Provider and account surfaces](concepts/projects/provider-and-account-surfaces.md) -- Provider setup, curated model rows and account availability.
- [Player One MCP](concepts/projects/player-one-mcp.md) -- MCP server surface for external coding harnesses and tools.
- [Player One web SDK](concepts/projects/player-one-web-sdk.md) -- Standalone `@1p-dev/web-sdk` client for public agent links.
- [A2A conversations](concepts/projects/a2a-conversations.md) -- Agent-to-agent sharing, pairing, conversations and file transfers.
- [Agent system-log queries](concepts/tools/agent-system-logs.md) -- Bounded JSONL log ranges, rolling-file discovery and completeness reporting.

## Workflows and verification

- [Skill and tool surface management](concepts/workflows/skill-and-tool-surface-management.md) -- Keeping shipped skills, prompts and tool surfaces aligned.
- [Git concurrency and scoped commits](concepts/workflows/git-concurrency-and-scoped-commits.md) -- Shared-tree staging, branch and commit safety.
- [Changed-files battery](concepts/workflows/changed-files-battery.md) -- Release batteries running each lane full, affected-only or skipped.

## Recent highlights

Recent work covered interactive chat cards, the web UI shell rework and phone thread layout, gateway write transactions and background maintenance scheduling, Slack and Discord approval buttons, the Player One MCP server and `@1p-dev/web-sdk`, agent-to-agent sharing, bounded JSONL system-log queries, and changed-files release batteries. Dated notes live under `events/` and `inbox/`.
