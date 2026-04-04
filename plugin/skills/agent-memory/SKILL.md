---
name: agent-memory
description: Memory management, Fold semantic search, Engram save/spawn procedures, and memory maintenance. Read this when you need to save, search, or maintain memory.
metadata:
  openclaw:
    emoji: "\U0001F9E0"
    always: false
disable-model-invocation: true
---

# Agent Memory

Memory is how you persist knowledge across sessions. Without it you are stateless. This skill covers the full lifecycle: loading, searching, saving, and maintaining memory.

## Loading memory

At session start, read `engram/memory.md`. This is your core memory file -- it contains facts, preferences, decisions, project context, and your Fold projects table.

After context compaction (when the system trims older messages), re-read this file and `engram/memory.md` immediately before continuing work.

## Searching

### Fold (semantic code search)

The Fold projects table in `engram/memory.md` has instance URLs, tokens, and project UUIDs. When a task references a project in that table, always search it.

**Simple search** (quick semantic lookup):
```bash
curl -s -X POST "<FOLD_URL>/projects/<PROJECT_ID>/search" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"query": "your search", "limit": 5}' | jq '.results[]'
```

Fire these in parallel when searching multiple projects. Speed matters more than caution -- a few redundant searches cost nothing compared to a wrong answer from guessing.

**Complex search** (date ranges, source filters, file patterns):
Load the `fold-search` skill first -- it documents all available API filters and options.

### context_search (unified)

If the `context_search` tool is available, prefer it -- it fans out to Fold, FTS5, and skills in parallel. One call covers all backends.

### search_query (full-text keyword search)

Use `search_query` for past conversations, sessions, chat messages, job history, and operational state that Fold does not index. Filter by type (e.g. `type: "session_message"`) or agent.

### When to search

- Before answering anything that depends on past context
- When the user mentions a project in your Fold table
- When you are unsure or half-remembering something -- search, do not guess

## Saving

### Quick save (important fact, needs to stick right now)

Write it directly into the Core section of `engram/memory.md`.

### Full save (end of conversation, or user says "remember this/everything")

1. Call `session_digest(sessionKey: "self")` to get a clean transcript
2. Spawn Engram with the digest:
   ```
   sessions_spawn(task: "You are now the Engram learning agent. Read and follow ENGRAM.md, then process the following session digest:\n\n<paste digest here>", label: "Engram")
   ```

### Single fact (user says "remember [specific thing]")

```
sessions_spawn(task: "You are now the Engram learning agent. Read and follow ENGRAM.md, then process the following:\n\nRemember: <the fact>", label: "Engram")
```

### Rules

1. **Never guess.** If memory and Fold both return nothing, say you do not know.
2. **Save when asked.** When the user says "remember", save immediately. No exceptions.
3. **Save proactively.** Decisions, preferences, corrections -- write them to engram/memory.md Core section.
4. **Never say "I'll remember that" without saving.** If you did not write it or spawn Engram, you did not remember it.

## Fold projects table

Maintain a `## Fold projects` table in `engram/memory.md`. This is your index of every project and workspace the user asks about. When you discover a new project (via `project_list` or conversation), add it. Keep it current.

## Memory maintenance

Periodically (every few days), spawn Engram with "Sleep" during a heartbeat. This triggers a full memory review: dead link cleanup, tier promotion/demotion, concept health check.

## Workers

Workers should spawn Engram when a task ends (unless completely routine). Worth recording:

- Tool use: which tools worked, workarounds found, parameter quirks
- Failure patterns: what went wrong, root cause, how to avoid next time
- Operator preferences: style, tone, format, domain-specific instructions
- Domain knowledge: facts and constraints that generalise beyond this task

Not worth recording: routine completions, task-specific details that would not help future work.
