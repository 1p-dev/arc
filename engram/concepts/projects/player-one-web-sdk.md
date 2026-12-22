---
created: 2026-09-30
updated: 2026-09-30
---

# Player One web SDK for public agent links

`packages/web-sdk` owns `@1p-dev/web-sdk`, a standalone browser/Node package wrapping the pinned A2A SDK's public JSON-RPC client factory. It contains no UI and needs no runtime-tree install. `connectAgent(link, options)` exposes send, stream, resume, cancel, reset and conversation identity. The link itself is the card URL.

Storage adapters may be synchronous or asynchronous; writable localStorage falls back to process memory. Conversation context persists per conversation key/link, with the task id only while a turn is open. Each message creates a new task, never reuses the previous task id. An origin-scoped random visitor id supports continuity, not authority, and can be disabled.

Map typed JSON-RPC errors through their cause, not English text. Intercept HTTP door refusals before the underlying transport flattens them; expose distinct link-unavailable, limit, conversation-not-found and network errors. A body-stream TypeError is a recoverable network failure, for which an app may resume.

Browser proof needs CORS enforcement: Node fetch passed while the stock card resolver's A2A-Version header triggered a refused preflight. The route now permits Content-Type, A2A-Version and A2A-Extensions; this wrapper fetches the card with plain GET to avoid an extra round trip. SDK wire/parity tests pin runtime refusal words and visitor-id validation.

Use type-only imports from the upstream package root to avoid duplicate codecs. Its prebundled client retains unused transport machinery, so sideEffects:false did not reduce it. The package requires Node 20 or later. A fresh npm/Vitest peer-resolution failure was addressed by the package's own legacy-peer-deps setting; it is not permission to alter another workspace's install.

Proof and failed approaches: an internal note. Current package conventions: [web-sdk dev-skill](../../../dev-skills/web-sdk/SKILL.md). Public-link security belongs to the agent-sharing concepts.
