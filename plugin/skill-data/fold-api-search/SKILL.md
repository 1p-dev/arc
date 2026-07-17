---
name: fold-api-search
parent: fold-api
description: "Find and read indexed content in a Fold project over HTTP: semantic search, reading the actual files behind the results, listing/filtering memories by tag or author, and pulling an AI-ready context bundle for a task. Use when you need to drive Fold search directly rather than through context_search -- 'where is X', 'how does Y work', 'read this exact file from fold'. Trigger on 'search fold', 'query fold', 'find code with fold', 'read a fold file', 'fold context for', 'where is X in the repo'."
metadata:
  openclaw:
    emoji: "🔎"
tier: deferred
tags: [fold, api, search, read, context, retrieval]
disable-model-invocation: true
---

# Fold API: search and read

Run every protected request below through the approved Fold binding described by `fold-api`, using `easy request` or `easy use`. In compatibility commands, `$FOLD_TOKEN` is only the broker-supplied harmless marker; never set it to the credential value.

The winning pattern is **search to find files, then read the files**. Search gives you summaries and paths; the answer lives in the source you then fetch. Don't try to reason off summaries alone.

> On Easy, `context_search` already covers semantic Fold search interleaved with memory/FTS/skills. Use the raw endpoints here when you want full control of the query/score/source, or to read an exact file slice by path.

## Semantic search

```bash
curl -s -X POST -H "Authorization: Bearer $FOLD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "query": "how user auth tokens are validated and refreshed",
        "limit": 10, "min_score": 0.4 }' \
  "$FOLD_URL/projects/$PROJECT/search"
```

Body fields:

- `query` (required) -- natural language. See "writing queries" below; this is where the gains are.
- `limit` -- default 10.
- `min_score` -- default 0.4. Lower (try 0.25) to widen, raise to tighten.
- `source` -- `file` | `agent` | `git`. `file` = indexed code, `agent` = notes agents saved, `git` = commit-derived.
- `after` / `before` -- ISO 8601, filter by created date.

Response: `{ query, results[], total, took_ms }`. Each result: `id`, `title`, `content` (the **summary**, not the file), `snippet`, `score`, `combined_score`, `line_start`/`line_end`, `metadata { source, file_path, author, tags, language }`, and `related_sections[]`. Results are sorted by score.

### Same-file hits are grouped (`related_sections`)

When several sections of one file match, only the **best** hit appears top-level; up to five more from the same file nest under it in `related_sections` (same item shape, recursive one level). `limit` therefore counts *files-ish*, not raw sections, and the freed slots surface other files. Two consequences:

- **Do not dedupe results by `file_path` yourself** -- you'd discard the sections the server already grouped for you. Recurse into `related_sections` instead; each entry carries its own `line_start`/`line_end` for targeted reads.
- The field is omitted when a result has no extra sections -- treat a missing key as "no extra sections", not an error.

**The trap:** `tags`, `author`, and `file_pattern` are accepted by this endpoint and then ignored. A search filtered "by tag" will quietly return unfiltered results. If you need tag or author filtering, use the list endpoint below, not search.

(There is a second, near-identical endpoint `POST /projects/$PROJECT/memories/search` that returns each memory with a per-item `score`. Same semantic engine, same grouping into `related_sections`, same `tags`/`author`-are-ignored caveat. Use the plain `/search` above unless you specifically want the full memory record shape.)

### Writing queries that land

The query is embedded and matched against the **summaries**, which are written as full sentences -- so describe what the code *does* ("function that validates JWT tokens and checks expiration"), not its identifier ("validateToken"). Queries are cheap (one embedding + one vector lookup), so for a feature investigation fan out several narrow ones in parallel -- UI layer, service layer, data layer -- rather than one broad query.

## Read the actual file

```bash
curl -s -H "Authorization: Bearer $FOLD_TOKEN" \
  "$FOLD_URL/projects/$PROJECT/files/crates/fold-core/src/services/permissions.rs?offset=45&limit=60&numbered=true"
```

This returns **plain text** (the file slice), not JSON, plus `X-Total-Lines` / `X-File-Size` headers. The path is everything after `/files/`, relative to the project root.

Line-slicing query params, **mutually exclusive** (pick one mode):

- `offset` + `limit` -- 1-indexed window.
- `head=N` -- first N lines.
- `tail=N` -- last N lines.
- `numbered=true` -- prefix line numbers.

Limits: 5000 lines per request, 10 MB per file. Binary files return JSON `{ "binary": true, ... }` with no content instead of bytes.

## List / filter memories (this is where tag and author filtering works)

```bash
curl -s -H "Authorization: Bearer $FOLD_TOKEN" \
  "$FOLD_URL/projects/$PROJECT/memories?author=operator&tags=architecture&sort_by=updated_at&sort_dir=desc&limit=20"
```

Query params: `source`, `author`, `tags` (comma-separated, AND-filtered), `q` (basic text match, not semantic), `created_after`/`created_before`/`updated_after`/`updated_before`, `offset`, `limit`, `sort_by` (`created_at`|`updated_at`|`title`), `sort_dir`. Use this for "what did this author write", "what's tagged X", "what changed recently", anything where you know the metadata but don't have a semantic question.

## AI-ready context bundle

When you want a curated, ranked block to drop straight into a prompt rather than raw hits:

```bash
curl -s -X POST -H "Authorization: Bearer $FOLD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "task": "describe how the indexer handles file changes", "limit": 20 }' \
  "$FOLD_URL/projects/$PROJECT/context"
```

Returns `{ task, context[], summary, suggestions }`. `summary` is LLM-generated over the hits (so it needs a working LLM provider on the server; it may be null if none is configured). `sources` (array of `file`/`agent`/`git`) optionally narrows it. Use `/search` when you want to inspect and choose; use `/context` when you just want the relevant material assembled.

## Multiple projects

There is no cross-project search endpoint. Search each project's slug in parallel and merge. If the operator listed "related projects", search those too.

## Telling a user

Report findings in their terms: which files hold the answer and what they do. Skip scores, endpoints, and the slug.
