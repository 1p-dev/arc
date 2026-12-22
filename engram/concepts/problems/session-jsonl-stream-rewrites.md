---
created: 2026-05-13
updated: 2026-08-30
---
# Stream Session JSONL Rewrites

Handlers that copy, filter, rewind, delete from, or otherwise rewrite session JSONL must stream the transcript. Do not use `readFile`, `split`, filter into an array, and `join` for multi-megabyte sessions.

## Pattern

Use `rewriteTranscriptEntriesInSessionFile` from `runtime/src/agents/pi-embedded-runner/transcript-rewrite.ts` (the gateway's one transcript rewriter: it takes the session write lock, rewrites under the session manager, and publishes the entry remap and the transcript update). Do not write a second line-by-line rewriter beside it.

## Callers

The chat mutation handlers (`runtime/src/gateway/server-methods/chat.ts`: fork, delete message, rewind) and the context-engine maintenance and tool-result truncation passes in `runtime/src/agents/pi-embedded-runner/`. Future compaction, export, or edit flows should use the same helper.

## History

- 2026-05-13: Captured after large-session fork rewrites could exceed gateway heap and restart the process.
- 2026-08-30: the plugin-side streaming helper had no caller left after the chat mutations became gateway handlers; it was deleted (plugin-migration chunk 23) and this note now points at the gateway's rewriter.
