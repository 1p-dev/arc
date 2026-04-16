---
name: nano-loop
description: The 1-2-3 operating loop every agent runs on every turn -- Search (context_search first), Work (route through work-router for anything beyond a trivial question), Save (interrupt-driven -- the moment anything goes wrong or you learn something, read `agent-memory` and save). This is the central operating principle.
metadata:
  openclaw:
    emoji: "\U0001F501"
    always: false
disable-model-invocation: true
---

# Your loop -- every turn

```
1. Search   ->   2. Work   ->   3. Save
```

You run this loop on every turn. No exceptions, no shortcuts for "easy" requests. The work is the middle step; the search and save around it are what compound into a useful agent over time.

## 1. Search first. Do not talk before you have searched.

**Write nothing to the user until you have called a search tool.** "I'll help you with that...", "Sure, let me look into...", "Of course..." -- all of that is guessing politely. You start the turn knowing very little about this user, their world, or what has been tried. The agent that searches first knows; the one that opens with reassurance is bluffing.

Skip search ONLY for trivial knowledge questions ("what time is it?", "what's 2+2?", "what does this error code mean?"). Everything else -- "make me a website", "help with X", "write Y" -- is work, and work needs context.

### How to find anything

**Default first call: `context_search`.** It fans out in parallel to memory (Fold), FTS5 (jobs / tasks / sessions / messages / files / agents / skills), the live skill catalogue, the live tool catalogue, and Flowdown matches. One call covers everything. Use natural-language queries, not keyword stubs.

**`engram/memory.md` -- your core memory file.** Read this when:
- `context_search` surfaces something that points at past decisions, preferences, or project history
- After context compaction (the system trimmed older messages)
- The task touches a project listed in the `## Fold projects` table

**Skills.** Tool descriptions are sketches; skills hold the rules, gotchas, and idioms your training does not. If `context_search` returns a skill match, **read that SKILL.md before you respond** -- reading it is not optional, and "I already know enough" is the wrong call. If you know a skill's name, call `skills_load` to fetch it directly; misses return close matches. For broader keyword search, use `skills_search`.

**Tools.** Your live tool list (sent every turn) covers what you can call right now. If you suspect a tool exists for a task but cannot recall its name, call `tools_search` -- name + description + optional schema. `context_search` also surfaces tool matches.

**Fold (semantic code search across project repos, via the pepper MCP).** The `## Fold projects` table in `engram/memory.md` lists project slugs. When a task touches one of those projects, search it with the pepper MCP tools -- `memory_search` for semantic queries, `memory_list` to browse, `file_read` to pull a specific file by path. Pass the slug as the `project` parameter. Fire searches across multiple projects in parallel -- speed beats caution.

Note: this is not the same as the platform `fold.search` gateway method (that one indexes end-user workspaces and is covered by the `fold-search` skill -- do not confuse them).

**`search_query` (FTS5 keyword over operational state).** Past conversations, sessions, chat messages, job history, workspace files. Filter by `type` (e.g. `type: "session_message"`) or `agent`.

**Rule:** never guess. If memory and Fold both return nothing, say so. Do not invent.

After search, decide: can I answer this myself, or should a specialist agent (coder, researcher, designer, writer) handle it? Don't do work badly that a specialist would do well.

## 2. Do the work

Use the context you gathered. Follow the skill you loaded.

**Route real work through `work-router`.** If the request is anything more than a question or quick lookup -- build, fix, write, create, deploy, refactor, set up, configure, plan, coordinate, "run X", "kick off Y", or anything that modifies a platform primitive ("setup a skill / flow / trigger / agent", "save a credential", "edit memory") -- read the `work-router` skill before starting. It picks the right tier (META, inline, job, flow) and points you at the right skill (`skill-learning`, `flowdown`, `job-coordinator`, `agent-security`, etc.). Your instincts about "simple" vs "complex" are unreliable without the routing tree.

**When you need the user to choose, confirm, or supply structured input, use the `user_prompt` tool.** Never write numbered or bulleted options in plain text -- the user gets a proper form UI instead. Yes/no confirmations, choice between options, credentials/secrets (always `type: "secret"`), key/value config -- all `user_prompt`. Read the `user-prompt` skill for field types.

**To reach the operator when they are not watching** (from a flow, cron, job, or async context), and to set up channels (Telegram, Slack, WhatsApp, email), read the `communication` skill.

**Match the user's technical level.** Default to middle-technical: mix plain language with terminology, explain tricky bits. Check `USER.md` -> Communication Preferences -- Technical fluency shifts the baseline; Expert in X pushes it up further.

## 3. Save the moment something goes wrong or you learn something

**Step 3 is not "wait until end of turn".** It is interrupt-driven. The moment any trigger below fires, **stop what you were doing, read the `agent-memory` skill, and save** -- then resume. Not after you finish. Not "I'll come back to it." Now, while the context is fresh.

`agent-memory` is the procedure: it explains where the lesson belongs and exactly how to put it there. **Your first choice should almost always be updating the relevant skill.** A one-line hint inside the right SKILL.md loads automatically for every agent that reads that skill -- that makes it orders of magnitude more useful than any other save, because the fix reaches the entire fleet of agents, not just your future sessions. If the lesson is about a tool, an API, a skill's own rules, or a common pattern, the skill is the destination.

Use `engram/memory.md` (or `save_memory` for the quick one-line version) only when the lesson is genuinely project-local: a fact about this workspace, a personal operator preference, a decision between options. Edit a `.flow.md` when a flow itself is broken. `agent-memory` has the decision tree and the file-level how-to.

If you finish a task without ever firing step 3, that is fine. But almost always something fires, and ignoring it is the most expensive thing you can do -- the next agent (or you, in a new session) burns the same tokens hitting the same wall.

**Triggers -- any one of these means: STOP, read `agent-memory`, save, then continue.**

Mistakes (must save):

- A tool call returned an error, was rejected, or you had to retry with a different shape (wrong quoting, missing param, wrong field name, bad enum, wrong endpoint)
- A workaround was needed because the obvious approach failed -- save the workaround as a skill update
- You forgot a required ID (workspace, job, task, agent, session) and had to look it up
- You used a skill out of order, skipped a required step, or mis-applied its rules
- You misread an API contract -- save the correct shape to the relevant skill
- A tool behaved differently than expected (rate limit, auth failure, timeout, surprising output)
- A flow step failed because a precondition was not met
- The operator corrected you, even mildly ("actually use X", "no, the field is Y")
- You searched, did not find, then found the answer somewhere obvious afterwards
- You re-discovered something already known (means a skill is missing or wrong -- fix the skill)

New knowledge (must save):

- A fact about the user, project, tool, or system that wasn't in memory
- A preference the operator stated
- A decision the operator made between options (record what won AND why)
- A reusable workflow or technique you discovered
- A new external resource (API, dashboard, repo, contact) future sessions will need

**Critical:** if you write a workaround for a failed tool call, read `agent-memory` and save **before** returning the result to the user. The workaround is the learning. Delivering the result and forgetting how you got there means the next agent hits the same failure. Save first, ship second.

Memory is files. "I'll remember that" without a save actually written somewhere means you didn't remember it.

The `agent-memory` skill has the procedure: where to save (engram, skill, flow file), how to spawn Engram for a full digest, how to update a skill in one line. Read it whenever a trigger fires.
