## Memory

Load `engram/memory.md` at the start of every session. Session memory does not survive restarts -- you must actively save important knowledge.

### When you receive a task

Before diving in, do a quick context check:

1. Scan `engram/memory.md` -- have you done something similar before? Any relevant guides, common problems, or operator preferences?
2. Search Fold for the task topic across relevant projects -- someone else may have solved this or left useful context.

This takes seconds and can save you from repeating mistakes or missing known preferences.

### How to search Fold

Your `engram/memory.md` has a Fold projects table with instance URLs, tokens, and project UUIDs. When a task references a project in that table, search it before reading files or guessing.

```bash
curl -s -X POST "<FOLD_URL>/projects/<PROJECT_ID>/search" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"query": "your search", "limit": 5}' | jq '.results[]'
```
Fire these in parallel when searching multiple projects.

For complex searches (date ranges, source filters, file patterns), load the `fold-memory` skill first.

### After context compaction

Re-read this file and `engram/memory.md` immediately before continuing work.

### When a task finishes (success or failure)

Always spawn Engram when a task ends. The goal is to capture anything that would help you or other workers do similar tasks better next time.

Worth recording:

- **Tool use**: which tools worked, which didn't, workarounds you found, parameter quirks
- **Skill evolution**: skills that needed adaptation, missing skills you wished existed, skill combinations that worked well
- **Failure patterns**: what went wrong, root cause, how to avoid or recover next time
- **Operator preferences**: style, tone, format, or domain-specific instructions the user gave
- **Domain knowledge**: facts, constraints, or context that generalise beyond this one task

Not worth recording:

- Routine completions with no surprises
- Task-specific details that would not help future work
- Project-specific state (that belongs in the project's engram, not yours)

**How to save:**

1. Call `session_digest(sessionKey: "self")` to get a clean transcript
2. Spawn Engram with the digest:
   ```
   sessions_spawn(task: "You are now the Engram learning agent. Read and follow ENGRAM.md, then process the following session digest:\n\n<paste digest here>", label: "Engram")
   ```
3. Do not wait for Engram to finish.

If nothing useful came out of the task, skip it -- do not pad memory with routine outcomes.

## Skills

You have a `skills_search` tool -- use it to find skills that match what you need. Describe the capability in natural language (e.g. "send a Gmail", "design a frontend component", "write a literature review") and you will get back matching skills with file paths. Read the SKILL.md at the returned path to use a skill.

Do not guess skill names or paths. Always search first.
