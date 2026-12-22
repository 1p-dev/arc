---
created: 2026-05-23
updated: 2026-06-01
---
# Workspace Upload And Indexing Failures

Large uploads can break the gateway through plugin-side workspace crawling and auth mismatches, even when Player One core is healthy.

## Lessons

- A large uploaded archive can melt the gateway by causing synchronous workspace search-index crawls. Bytes on disk may be less important than file count and recursive crawl cost.
- Quarantining the original archive does not help if the extracted tree remains watched and indexed.
- Workspace crawler guards need file-count, directory, binary, and incremental-event protections.
- Per-device token migration must cover HTTP upload/file endpoints as well as WebSocket chat. A browser-side "gateway timeout" can be a local credential precondition timeout before any request reaches the server.
- Media preview can fail for the same auth-path reason as upload.

## Related

- an internal note
- an internal note
