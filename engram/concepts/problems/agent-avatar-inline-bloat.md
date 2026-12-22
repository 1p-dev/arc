---
created: 2026-04-12
updated: 2026-04-12
---

# Agent avatar inline bloat in agents.list

Player One core used to inline each agent avatar as a base64 data URL in
`agents.list`. With hundreds of agents this produced a single huge WebSocket
response frame, overloaded ingress/browser parsing, and left the UI stuck on
gateway readiness despite the backend responding.

## Root cause

`listAgentsForGateway` called `resolveIdentityAvatarUrl` for every agent. That
read avatar files from disk, base64-encoded them, and embedded them in the list
response. The per-file `AVATAR_MAX_BYTES` cap did not enforce any per-response
budget.

## Fix

An earlier fork changed `listAgentsForGateway` to set `avatarUrl: undefined` for bulk
list responses. The UI can lazy-load avatars through the existing control-UI
avatar endpoint, and `identity.avatar` still carries the source path.

## Diagnostic pattern

- Wrap `window.WebSocket` in the browser to log incoming frame sizes.
- Look for one large frame tied to `agents.list`.
- Check total avatar bytes on disk and compare with base64 overhead.
- Gateway RPC timeouts with `readyState: OPEN` can still be a half-open receive
  path; log `readyState`, `bufferedAmount`, pending request count, and status.

## Rule

Never inline large binary blobs in list RPC responses. Return metadata and URLs;
load binaries lazily.

## History

- 2026-04-12: Production scale incident diagnosed and fixed in an earlier fork.
