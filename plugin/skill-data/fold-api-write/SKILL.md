---
name: fold-api-write
parent: fold-api
description: "Write knowledge back into a Fold project over HTTP: save an agent memory (a decision, spec, post-mortem, or session note), update it, or delete one. Use when an agent wants to persist what it learned so future sessions can find it, or when correcting/removing a memory it owns. Trigger on 'save this to fold', 'write a fold memory', 'remember this in fold', 'record this decision in fold', 'update a fold memory', 'delete a fold memory'."
metadata:
  openclaw:
    emoji: "✍️"
tier: deferred
tags: [fold, api, write, memory, persist]
disable-model-invocation: true
---

# Fold API: writing memories

Run every protected request below through the approved Fold binding described by `fold-api`, using `easy request` or `easy use`. In compatibility commands, `$FOLD_TOKEN` is only the broker-supplied harmless marker; never set it to the credential value.

You write to capture **why** and **what was decided**, the things that aren't recoverable from the code itself: an architectural decision, a spec, a gotcha, a session summary. These become `source: agent` memories. Future searches surface them alongside the indexed code, so write them the way you'd want to find them.

A memory you create is embedded and indexed immediately, so it's searchable straight away.

## Create

```bash
curl -s -X POST -H "Authorization: Bearer $FOLD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Why projects and repositories were merged",
    "content": "A project IS a repository now. provider is local|github|gitlab; root_path is required. We removed repository_id from memories and jobs. Rationale: ...",
    "tags": ["architecture", "decision"],
    "author": "claude"
  }' \
  "$FOLD_URL/projects/$PROJECT/memories"
```

Body: `content` (required) is the only must-have. `title`, `author`, `tags[]`, `file_path` (set it if the note is *about* a specific file, so it links to that file), and `slug` (auto-derived from the title if omitted) are optional.

### Write so it's retrievable

Search matches your query against summaries written as sentences (see `fold-api-search`). Mirror that when you write:

- Put the searchable claim in the **title and first sentence**, in plain prose. "JWT refresh happens server-side on every request" beats "refresh notes".
- Tag deliberately. Tags are how a later agent filters via the list endpoint (search ignores tags). Reuse existing tag names rather than inventing synonyms.
- One idea per memory. A memory that says three things is hard to surface for any of them.

## Update (must be a memory, not an indexed file chunk)

```bash
curl -s -X PUT -H "Authorization: Bearer $FOLD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "content": "...revised...", "tags": ["architecture"] }' \
  "$FOLD_URL/projects/$PROJECT/memories/$MEMORY_ID"
```

Only the fields you send change. Updating re-embeds the memory.

## Delete (confirm with a human first)

```bash
curl -s -X DELETE -H "Authorization: Bearer $FOLD_TOKEN" \
  "$FOLD_URL/projects/$PROJECT/memories/$MEMORY_ID"
```

Deletion is destructive and not something to do on your own initiative. Get explicit go-ahead. The same goes for `POST /projects/$PROJECT/memories/flush` (bulk-deletes every memory whose `file_path` matches a regex) -- run it with `{ "dry_run": true }` first to see what it would hit, and never run it for real without sign-off.

## What not to write

Don't re-save what Fold already indexes from the source: the code structure, what a function does, the file layout. That's already searchable. Write the layer above it: the decision, the constraint, the "we tried X and it broke", the thing a newcomer (or your next session) would have to be *told*.

## Writing vs the file watcher

If this project indexes a real repo, committed files get indexed automatically. Your agent memories are additive on top, they don't replace file indexing, and you don't need to write a memory for something that's already in a tracked file. Reserve writes for the genuinely non-obvious.

> Easy's own per-agent memory (Engram / the Search-Work-Save loop) is a separate system from writing into a Fold *project*. Use Fold writes when you specifically want a note to live alongside an indexed codebase that `context_search` and other agents can retrieve. See `easy-memory-search` for the agent's own memory.
