---
created: 2026-03-11
updated: 2026-03-11
---

# session_digest tool

Tool at `runtime/src/agents/tools/sessions/session-digest.ts` that reads session transcripts and returns clean markdown. It strips thinking blocks, tool calls, tool results and system prompts, keeping operator messages and assistant text responses.

## Key features

- `sessionKey: "self"` resolves to the calling agent's own session (passed via `ctx.sessionKey` at registration)
- `maxChars` parameter (default 30k) prevents blowing up Engram's context window
- Returns formatted markdown with `### Operator` / `### Assistant` sections separated by `---`
- Schema: `SessionDigestInput` in `tool-schemas.ts`
- Registered in `index.ts` with `ctx.sessionKey` passthrough

## Current Engram handoff

Use `session_digest(sessionKey: "self")` when a coordinator needs a compact,
inline session handoff. It reduces transcript noise before the next agent or
Engram turn; it does not replace durable memory intake. Record durable,
retrieval-worthy facts in the relevant Memory Space inbox or an existing known
concept, then let a later sleep run reconcile broader memory changes.

## Files

- `runtime/src/agents/tools/sessions/session-digest.ts` (implementation)
- `runtime/src/agents/tools/registry/tool-schemas.ts` (SessionDigestInput)
- `runtime/src/agents/tools/core-tools-install.ts` (registration)
