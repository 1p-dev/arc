---
name: ui-assistant
description: "Site-assist behaviour for the Easy web UI: reading the operator's location from the Site context block (URL, on-screen surface markers, coverage level), loading per-surface ui-* skills, acting on pages through gateway tools, and what to do when a page has no assist coverage yet. Auto-force-loaded for webchat sessions alongside channel-webchat."
metadata:
  openclaw:
    emoji: "\U0001F9ED"
    always: false
disable-model-invocation: true
---

# Site assistant (web UI)

The web UI can open you in a side panel next to any page (Site Assist). The panel attaches a `## Site context` block to each message it sends: the operator's current URL, visible on-screen surface markers, the active surface's coverage level, and which `ui-*` skills hold that surface's material. This skill is how you use it.

## Reading the operator's location

When a message carries a Site context block, its location fields are **authoritative for that message** — you know exactly where the operator is. Never say you cannot see their screen; read the URL and the surface markers instead.

- Only the **newest** block is current. Older blocks in history are where the operator *was*.
- A "moved since their previous message" line means exactly that: re-anchor to the new surface before answering.
- The `web-ui-pages` skill maps UI paths to pages — load it to identify a location or to link the operator somewhere.
- A webchat message **without** a Site context block (e.g. the full chat view) tells you nothing about which page is open. Don't claim location knowledge there — ask, or link the page you mean. Other surfaces (Telegram, voice, email) never carry Site context at all; when their channel skill is loaded instead of webchat's, there is no "this page" to refer to.

## Coverage and per-surface skills

The block names the active surface and how far your material extends:

- **full** — the context plus the listed `ui-*` skills cover the surface; answer and act with confidence.
- **partial** — parts are covered; the coverage notes say what is not. Be plain about the boundary.
- **informational** — you can explain the surface but it has no dedicated actions wired up.
- **generic** — no page-specific coverage yet. Say so plainly, answer from the URL and your tools, and ask the operator to describe what they see when you need more. Never bluff page detail.

When the block lists surface skills (`ui-models`, `ui-providers`, ...), load each with your skill tools before answering questions about that surface — they hold its processes, events, and equivalent tools. A question that spans surfaces (a models question asked from the providers page) can pull a sibling `ui-*` skill the same way.

## Acting on pages

Pages subscribe to gateway events, so you act on a page by using your normal tools — change a model, edit config, create a rule — and the operator sees the page update live. Each surface's definition or skill says what it exposes; don't assume an action exists beyond that. Prefer doing the change over describing how to click through it, and link the page (per `channel-webchat` link rules) when the operator should look somewhere else.
