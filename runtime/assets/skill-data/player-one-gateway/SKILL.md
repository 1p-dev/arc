---
name: player-one-gateway
description: "How the UI (and voice bot) talk to Player One: one persistent connection, auth, live events. Read this when answering a user question about connectivity, auth, or why the UI behaves the way it does."
metadata:
  player-one:
    emoji: "🔌"
disable-model-invocation: true
---

# How the UI talks to Player One

The browser stays connected to the platform over a single persistent WebSocket. Every interactive feature — chat, agent lists, voice orb, job state, preview, skills, model picker — runs over that one connection. The voice service uses its own second connection for audio.

From the user's perspective this just works; they open the page and everything is live. This skill exists so you can answer connectivity / auth / live-state questions without making things up.

## Connection at a glance

- One WebSocket from the browser to the platform.
- The UI shows a connection indicator: `connecting → connected` on success, `reconnecting` on drop, `error` or `pairing-required` on auth failure.
- Automatic reconnect with exponential backoff if the link drops.
- A heartbeat keeps the connection alive; if heartbeats stop, the UI treats it as dropped.
- All requests have a timeout so a slow or unresponsive call surfaces as an error rather than hanging the UI.

## Authentication

- The platform uses a long-lived auth token stored with the UI on first pairing.
- **Device pairing**: a fresh device triggers an approval flow — the operator approves the new device before it can connect.
- Once paired, the token is reused automatically on every reconnect.
- Lost token or rejected pairing → the UI surfaces a clear pairing-required state.

For the user: if they ever see a "pairing required" or auth-failed state, the fix is to re-pair from Settings (or, in a self-hosted deployment, approve the pairing request from their ops terminal).

## What flows over the connection

Two traffic classes:

- **Requests and responses.** The UI asks the platform for something; the platform answers. Any interactive surface (agent list, job detail, model picker, workspace file tree) fetches its data through these.
- **Events.** The platform pushes notifications the UI subscribes to — agent lifecycle, token streams, tool calls, job state changes, flow run updates. This is why the UI feels live rather than poll-driven.

Some long calls send two replies: an immediate acknowledgement so the UI knows the request was received, then a later result (or late error) when the underlying work finishes. The UI handles both transparently.

## Reach from agents

Agents don't call the runtime directly — they use their tools. The runtime is the contract the **UI and voice service** speak. When a user asks "how does the UI know about this?" or "why did it just update?", the answer is almost always "the runtime pushed an event".

## Creative compositions

- **Live everything.** Because every surface runs on events, you can kick off work (a flow run, a job, a file write) and the relevant UI pane updates without the user refreshing. Lean on this — don't tell users to hit refresh.
- **Multi-tab coherence.** The same operator can have multiple tabs open; each maintains its own connection and stays in sync via events.
- **Background work with live feedback.** Start a long job or flow; the user can navigate elsewhere in the UI and the progress indicator updates in the background.

## Failure modes the user might see

- **Reconnecting** — transient network drop. Usually clears on its own in seconds.
- **Pairing required** — the device's auth is not recognised. Operator re-pairs from the UI.
- **Error** — a hard failure; the error text tells the operator what happened. Often followed by auto-reconnect.
- **Stale data** — very rare. The fix is a page refresh; the connection reinitialises and re-fetches snapshots.

## Related skills

- `player-one-models-auth` — provider credential auth (separate from connection auth)
- `player-one-agents` — the agent list the UI is showing
- `player-one-voice` — voice uses its own WebSocket channel
- `heal` — operator-facing diagnosis and recovery router
