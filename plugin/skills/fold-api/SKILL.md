---
name: fold-api
description: "Router for using a Fold instance over its HTTP API -- the semantic knowledge / codebase indexing system. Use when an agent needs to search or read Fold-indexed content, write a memory back, inspect or reindex a project, clean up an orphaned Fold project, authenticate, or diagnose a Fold failure, AND wants to drive Fold directly rather than through the unified context_search tool. Routes to the right fold-api-* child: search/read, write, projects/jobs, auth, troubleshooting, plus fold-tools for the Easy gateway methods and workspace-attachment state. Trigger on 'search the fold codebase', 'query fold', 'find code with fold', 'save this to fold', 'write a fold memory', 'reindex my fold project', 'delete/clean up an orphaned fold project', 'relocate/move a fold project without re-index', 'fold api token', 'fold returning nothing', 'attach/detach fold', 'pause fold', 'why is fold using tokens'."
metadata:
  openclaw:
    emoji: "🪺"
    always: false
tier: core
tags: [fold, api, client, semantic-search, memory, router]
disable-model-invocation: true
---

# Fold over the API (router)

Fold indexes source files (and agent notes, and git history) into a semantic store: each chunk gets an LLM summary and an embedding. You ask in natural language, it returns the chunks that mean what you asked, with their file paths and scores. You then read the actual files.

These are the skills for driving Fold **directly over its HTTP API**. Protected calls use an approved Fold broker binding, never a token held by the agent or its shell. Pick one child and stop reading; each is self-contained.

## First, decide: context_search or the raw API?

On Easy you usually do **not** start here. The unified `context_search` tool already fans out to Fold (alongside memory, FTS, skills, tools, flows) and is the right first stop for "where is X / how does Y work". Reach for these API skills when you need something `context_search` does not give you:

- writing a memory back into Fold (`fold-api-write`),
- inspecting or reindexing a project, watching a job (`fold-api-projects`),
- reading an exact file slice by path (`fold-api-search`),
- attaching/detaching Fold to a workspace or reading attachment state (`fold-tools`),
- diagnosing a Fold failure or token-usage concern (`fold-api-troubleshooting`).

For how `context_search` itself works and which Fold projects feed it, see the `easy-context-search` and `context-sources` skills.

## Dispatch table

| If you want to... | Load |
|---|---|
| Find code / answer "where is X", "how does Y work"; read indexed files; get an AI-ready context bundle | `fold-api-search` |
| Save a note, decision, or spec back into Fold; update or delete a memory you own | `fold-api-write` |
| List, inspect, create, relocate or explicitly remove an orphaned Fold project; trigger a reindex or git sync; watch a job | `fold-api-projects` |
| Verify Fold authentication, request a binding, or understand 401 vs 403 | `fold-api-auth` |
| Health check, decode an error, work out why search is empty, or pause/throttle Fold for token reasons | `fold-api-troubleshooting` |
| Use Easy's `fold.*` gateway methods, attach/detach Fold to a workspace, or read attachment state from the DB | `fold-tools` |

If a request straddles two (e.g. "search is empty because the project never indexed"), load both. They're short.

## The three values every child assumes

These skills need two non-secret values and one approved authority:

1. **`$FOLD_URL`** -- the instance base URL, no `/api` prefix, routes sit on root (default `http://localhost:8765`). Public probe: `GET $FOLD_URL/health` (no auth).
2. **A Fold broker binding** -- exact project, destination, methods and path scope approved for this principal. Use `easy request` for structured calls or `easy use <binding> -- <command>` for the compatibility examples in the children.
3. **`$PROJECT`** -- the project slug (preferred, e.g. `fold-example`) or UUID. Almost every route is scoped: `/projects/$PROJECT/...`. If you don't know it, list projects (`fold-api-projects`).

### Where the values come from on Easy

Read the Fold URL from the configured integration metadata or `fold-tools`. Search vault metadata for the existing Fold item and binding; if the exact authority is absent, request it from main through `oc_vault`. Never inspect gateway ENV, `openclaw.json` or a process environment for the bearer value.

Some child examples retain `$FOLD_TOKEN` only as the conventional harmless marker supplied inside `easy use`. Never set or expand it outside the brokered command. If Fold is not configured, say so rather than trying to mint or recover a token in an agent process.

## Quirks that bite, stated once

- **Search ignores `tags`, `author`, and `file_pattern`.** Both search endpoints accept those fields and silently drop them. Only `source`, `min_score`, and date ranges actually filter a semantic search. To filter by tag or author, list memories instead (`fold-api-search` covers both). This one is not guessable, hence the warning.
- **Search returns summaries, not file contents.** The `content` field is the LLM summary of a chunk. To get real code, read the file at `file_path` (`fold-api-search`).
- **Slug or UUID, your choice**, everywhere a project id is taken.
- **Destructive calls** (delete a memory, delete a project, detach, flush) need explicit human go-ahead. Never fire one off your own initiative.

## Talking to a user about this

The person you're helping does not care about endpoints or scores. Tell them what you found and what you're doing ("I searched the codebase and the auth logic lives in two files, I'm reading them now"), not the HTTP. Keep tokens and error codes out of anything user-facing.
