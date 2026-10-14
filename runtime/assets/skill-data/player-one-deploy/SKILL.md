---
name: player-one-deploy
description: "How the platform is delivered and kept up to date at a conceptual level -- deployment topology, update delivery, release cadence. No internal build or ops detail."
metadata:
  player-one:
    emoji: "🚀"
disable-model-invocation: true
---

# Deploy & Updates

From the user's perspective Player One is a hosted platform: you log in, you get a runtime, you use it. Internal build, patch, and deploy details are out of scope for what you (the LLM) need to know.

## Topology

The platform runs as a small set of cooperating services behind a single web endpoint:

- **UI** — React app served as a static bundle.
- **Runtime** — the agentic harness runtime with the Player One plugin loaded. Agents, tools, and runtime RPCs live here.
- **Voice Bot** — separate service for real-time voice conversations.
- **Search Indexer** — full-text search over sessions, jobs, tasks, skills.
- **Memory Backends** — Engram (markdown-in-workspace) and Fold (semantic vector search).

You reach all of them through the same hostname; internal routing is handled by the reverse proxy. Users never need to know which service answered a given call.

## Release cadence

Releases ship as version tags. The UI shows the current version in the footer. When a new version is live, users get an update banner via the in-app update-gate.

## Update delivery

One-time operator or system messages can be pushed to agents at session start. Use this for announcing new features, behavioural changes, or emergency fixes. Two scopes:

- **System updates** — main agent only.
- **Agent updates** — every agent sees it once.

Updates are delivered on the first turn of a new session, tracked so they fire exactly once per agent, and survive runtime restarts. Emergency updates take priority over routine ones.

## What to tell a user who asks "how does it deploy?"

Say it is a hosted platform with a small set of containerised services, and that detailed build / ops information is not something you expose. If they are the operator and need specifics, point them at the private operations docs — not at this skill.
