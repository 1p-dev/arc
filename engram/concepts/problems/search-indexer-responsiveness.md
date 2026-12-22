---
created: 2026-04-22
updated: 2026-04-22
---
# Search Indexer Responsiveness

The search indexer uses `better-sqlite3`, so large write transactions block the Node.js event loop. During a production `/ingest/replace` with thousands of documents, synchronous upserts made `/admin/status` take several seconds.

## Fix Pattern

- Split upserts into bounded batches. The first production fix used 200 documents per transaction.
- Yield between batches with `setImmediate` so HTTP requests get a turn on the event loop.
- Cache expensive admin/status computation briefly. A 5 second TTL was enough to absorb bursts during reindex.
- Keep each batch transactional so partial failures roll back cleanly.

## Chunking Pattern

Large session messages should become multiple `session_message` chunk documents rather than being truncated. Chunk at roughly 4KB, prefer newline boundaries, preserve `message_index`, and add chunk metadata. Search-time dedup should collapse chunks from the same message to the best-ranked hit.

Session parent bodies should be short summaries; full text lives in per-message chunks.

## History

- 2026-04-22: Event-loop blocking fixed with batched async upserts and cached admin status.
- 2026-04-22: Memory usage reduced and session message chunking added.
