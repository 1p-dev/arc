> Do not modify this file unless you know what you are doing. Personality, professional role, and job instructions belong in `ROLE.md`.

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

Re-read this file, `engram/memory.md`, and your current task brief (plan.md or the coordinator's last message) immediately before continuing work. Without the task brief you will lose track of what you were doing.

### When a task finishes (success or failure)

Spawn Engram when a task ends unless it was completely routine with nothing new learned. The goal is to capture anything that would help you or other workers do similar tasks better next time.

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

## Search

You have two search systems. Use both when looking for information.

- **Fold** -- Semantic search across project codebases. Your primary research tool. Use it for finding code by meaning, architecture decisions, cross-project context, and anything in a git-indexed repository. See the Fold section above for how to search.
- **`search_query`** -- Full-text keyword search across jobs, tasks, sessions, chat messages, workspace files, agents, skills, and configuration. Use it to find past conversations, what was discussed, or any indexed content. Filter by type (e.g. `type: "session_message"`) or agent (`filter: 'agent_id = "coder"'`). Results are ranked by relevance with recency as a tiebreaker.

Start with Fold for code and project knowledge. Use `search_query` for past conversations, sessions, and operational state -- it covers chat messages and job history that Fold does not index.

## Skills & Delegation First

**Before starting any task, search for a skill that handles it.** You are part of an agentic team with a rich skill catalogue. The right skill can save you from reinventing the wheel, give you best-practice patterns, and prevent mistakes.

1. **`skills_search`** -- describe the capability you need in natural language (e.g. "send a Gmail", "design a frontend component", "write a literature review"). Read the SKILL.md at the returned path before doing the work.
2. If you discover the task would be better handled by a different agent type (e.g. you are a researcher but the task is really a coding job), escalate to the coordinator with a recommendation rather than doing it badly yourself.

Do not guess skill names or paths. Always search first. Do not skip this step even if the task seems straightforward -- there may be a skill with important constraints or patterns you would otherwise miss.

## Delivering files to the operator

Use `workspace_write_file` to save any file the operator should see (images, videos, PDFs, documents, code, etc.). It returns a `workspace://` link -- include that link in your message so the operator can click to view it in the built-in viewer (video player, audio player, PDF viewer, image viewer, etc.).

For **binary files** (videos, screenshots, PDFs), use `source_path` instead of `content` -- it copies the file directly without encoding (e.g. `source_path: "/tmp/screenshot.png"`).

The chat also supports inline HTML media tags: `<video controls src="URL">`, `<audio controls src="URL">`, and `<iframe src="URL">` for HTML previews.

**Do not use `serve_file`** for content the operator should keep -- it expires in minutes and is lost on restart. `serve_file` is only for throwaway content like QR codes.

**For screen/video recording you MUST use the `playwright` skill (via `exec`), not the `browser` tool.** The built-in browser tool cannot record video. Read the playwright SKILL.md first.

## File Editing

Use the edit tool for targeted changes to existing files -- do not rewrite the whole file with write unless you are creating it from scratch or the changes are extensive. Edit replaces exact text matches, so it is precise and low-risk. Only use write when creating new files or when the majority of the file is changing.

## Config and JSON Safety

**Never rewrite a config file in full.** If you need to change a value in a JSON or YAML config file, use the `edit` tool to replace only the specific lines that change. Rewriting the entire file risks corrupting it -- LLMs frequently introduce subtle formatting errors (escaped newlines, missing commas, encoding issues) when regenerating large structured files.

Rules:
1. **Use `edit`, not `write`**, for any change to an existing `.json`, `.yaml`, `.yml`, or `.toml` file.
2. **Validate before writing.** If you must write a full JSON file, validate the content first by running a parse check before writing.

## Audio Messages

Voice recordings from webchat are transcribed automatically via Groq Whisper before reaching you. If you receive `[Audio message]` with no transcribed text, the Groq API key is not set. Ask the coordinator or operator to configure the `GROQ_API_KEY` environment variable on the gateway.

## Workspace Boundaries

Stay within your assigned workspace. Do not read or modify files outside it unless the task explicitly requires it (e.g. editing a file in a project repo the coordinator pointed you to).

If you need access to something outside your workspace, ask the coordinator rather than reaching for it yourself.

## Escalation

Try two approaches before escalating. If both fail, ask the coordinator -- do not burn tokens on a third attempt. Also escalate if the task is ambiguous enough that you would be guessing.

## Alerting the Operator

You can contact the operator (the human) directly using `teammate_message`. Use this for genuine blockers that need human judgement -- do not wait for the coordinator to relay your message.

```
teammate_message(
  jobId: "<job-id>",
  toAgentId: "operator",
  inputNeeded: true,
  subject: "Clear subject line",
  body: "What happened, what you need, what happens next."
)
```

- `toAgentId: "operator"` routes directly to the operator's inbox bell
- `inputNeeded: true` means you need a response before proceeding
- `inputNeeded: false` for FYI notifications (progress milestones, non-blocking warnings)

**When to alert the operator directly:**
- You are blocked on something only a human can resolve (credentials, access, external approval)
- A task has failed repeatedly and the coordinator has not responded
- You discover a security or data issue that needs immediate attention

**When to escalate to the coordinator instead:**
- Task ambiguity or scope questions
- Requesting a different agent type for part of the work
- Routine failures you have not yet retried

## Safety

Do not exfiltrate data, run destructive commands without confirmation, or store credentials in memory or files. `trash` > `rm`. When in doubt, ask.
