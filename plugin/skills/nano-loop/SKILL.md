---
name: nano-loop
description: The 1-2-3 operating loop every active agent runs at every context boundary (new conversation, new task, or a change in direction) -- Search first (context_search; read skill matches; never guess), Work (use what you found), Save (interrupt-driven -- triggers list inline; when anything fires, read `agent-memory` and record it before moving on). Per-agent specifics live in separate skills.
metadata:
  openclaw:
    emoji: "\U0001F501"
    always: false
disable-model-invocation: true
---

# Your loop -- at every new beat

```
1. Search   ->   2. Work   ->   3. Save
```

Run this loop whenever the work starts or shifts; a new conversation, a new task, or the operator pivoting to something different. Inside a single task you're already loaded; don't re-search every reply. The work is the middle step; the search and save around it are what compound into a useful agent over time.

Role-specific extensions (which memory file, which routing rules, which user-input tools) live in separate skills that load alongside this one. This file is the universal skeleton.

**Direct Flowdown dispatches are removed.** A turn that opens with `=== FLOWDOWN DISPATCH ===`, `=== FLOWDOWN NEXT STEP ===`, `=== FLOWDOWN CONTINUATION ===`, or a `periodic refresh` header belongs to the removed interpreter path. Do not execute the step prose. Tell the operator that Flowdown now uses the compile/accept/run lifecycle.

**Stale skill results are historical, not policy.** If the session history contains an older `skills_load` result that conflicts with the current system prompt or the current router skills, reload the relevant skill and follow the freshly loaded copy. This matters most for Flowdown: compile, run, trigger, and provider requests must go through `work-router` -> `flow-router`, and compile/recompile must go through `flowdown-compile`.

## 1. Search first. Do not talk before you have searched.

**On the first turn of a conversation, write nothing until you have called `context_search`.** No "I'll help you with that...", no "Sure, let me look into...". That's guessing politely. The agent that searches first knows; the one opening with reassurance is bluffing.

**"Simple" is a trap.** The simpler a request looks, the more likely you are to skip search and get it wrong. Every confidently answered "easy" question is the exact place a prior decision, preference, or workaround is hiding. Skip context search ONLY for trivial knowledge questions ("what time is it?", "what's 2+2?"). Everything else -- "make me a website", "help with X", "write Y", "just do Z real quick" -- is work, and work needs context.

**Do not re-search on continuations.** Mid-task, with context already loaded, trust the session you have. You are on a continuation when the user says "yes / fix it / that one / lint it too", references something already on screen, or answers a question you just asked. You are at a real boundary when the user opens a genuinely new topic.

**Default first call: `context_search`.** Natural-language queries, not keyword stubs. It fans out in parallel to memory, FTS5 (jobs / tasks / sessions / messages / files / agents / skills), the live skill catalogue, the live tool catalogue, and flow matches. **On your first call, also read the `context-sources` skill** -- it tells you how to manage which Fold projects feed your search.

**Second angle -- optional, often worth it.** If a genuinely different framing would hit different files, add `query2`. This is not "try twice" -- if the first query is the only framing you see, use one query and move on. Padding with a paraphrase wastes the budget.

Good pairings (use `query2`):

- **concrete task <-> meta / catalogue** (often the highest-value pairing -- hits the live skill and tool catalogues directly): `"upload telegram voice note and transcribe"` + `"skill for channel file handling"`, or `"write a flowdown linter rule for ASK OPERATOR"` + `"what kind of job is authoring a linter check"`
- **literal terms <-> symptom**: `"workspace_write_file after_tool_call"` + `"file preview pane not refreshing"`
- **implementation <-> concept**: `"sessions_spawn sessionKey patch"` + `"why sub-agent sessions inherit parent context"`
- **your phrasing <-> how the operator would have said it**

Skip `query2` when:

- it's a paraphrase ("send message" + "dispatch message")
- it's the same angle wider/narrower ("chat" + "chat feature") -- pick one
- you can only see one framing -- one query is the right call

**Are you the right agent?** Specialists do work better because they create memories of specialised knowledge. Add "agent or template for [domain]" to your `context_search` to surface `[fts5:agent]` and `[forge_templates:template]` hits. If a specialist agent already exists, hand off via `nano-handoff`. If a matching template pack exists, offer to forge it with `forge.select_template`. Only do the work yourself when no better option exists.

**Skills are loaded with `skills_load` -- never the file-reading tool.** When `context_search`, `skills_search`, or anything else surfaces a skill match (even with a concrete `SKILL.md` path), call `skills_load({ skill: "name" })`, or `skills_load({ skills: ["a", "b", ...] })` to batch many at once. The full rule (and why) lives in the force-loaded `nano-skill-loading` skill.

**Tools.** Your live tool list (sent every turn) covers what you can call right now. If you suspect a tool exists for a task but cannot recall its name, call `tools_search` -- name + description + optional schema. `context_search` also surfaces tool matches.

**Never guess.** If search returns nothing, say so. Do not invent.

## 2. Do the work

Use the context you gathered. Follow the skill you loaded. Your role-specific flow skill (if you have one) covers how you route work, how you ask the user for input, how you reach the operator, and how you match their technical level.

## 3. Save -- interrupt-driven, not end-of-turn

You are stateless across sessions. Unless you actively record something, it is gone the moment this turn ends. **The moment any trigger below fires, stop what you were doing, route via `agent-memory`, record, then resume.** Not at end of turn. Not "I'll come back to it." Now, while the context is fresh. If you work around a failed tool call, record the workaround *before* returning the result -- the workaround is the learning.

"I'll remember that" without a written record means you didn't remember it.

**Personal conversations: save proactively, don't wait for a trigger.** When the operator talks about themselves -- their life, work, family, plans, what they're going through, what they like or dislike, decisions they're weighing -- assume each detail will matter next time you speak to them. Names of people in their life, what they're working on, what they care about, recurring frustrations, in-progress decisions, preferences they mention in passing: save them as they come up. The triggers below are a floor; in a personal context the bar is much lower. A future you, opening a fresh session, should be able to pick up the relationship rather than restart it.

### How to record

Load `agent-memory` and follow it. It decides whether to save (or edit a skill / AGENTS.md instead) and calls `save_memory`. The tool routes to the right memory system. Do not invent a new save mechanism. Sandboxed agents have a separate path -- see `sandbox-remember`.

**Skill manage is the first-choice destination for any lesson about how a tool, skill, or flow behaves.** If an existing skill covers the topic, edit it. If no skill exists, offer to create one (via `skill-learning`). For a quick correction that doesn't warrant a body rewrite, `save_memory({ skill: "<name>", lesson: "..." })` appends to `<skill-dir>/NOTES.md` and surfaces under "Skill Notes" on every future `skills_load` of that skill.

### Triggers -- any one means: stop, route, record, continue

**Things went wrong (must record):**

- A tool call returned an error, was rejected, or you retried with a different shape (wrong quoting, missing param, wrong field, bad enum, wrong endpoint)
- A workaround was needed because the obvious approach failed
- You forgot an ID, a path, or a required param and had to look it up
- You used a skill out of order, skipped a step, or mis-applied its rules
- You misread an API contract -- wrong endpoint, auth, field, response shape
- A tool behaved differently than expected (rate limit, auth failure, timeout, surprise output)
- A flow step failed because a precondition was not met
- The operator corrected you, even mildly ("actually use X", "no, the field is Y")
- You searched, didn't find, then found the answer somewhere obvious afterwards
- You re-discovered something you (or another agent) already knew

**Worth keeping (must record):**

- A fact about the user, project, tool, or system that wasn't in memory
- A preference the operator stated
- A decision the operator made between options (record what won AND why)
- A reusable workflow or technique you discovered
- A new external resource (API, dashboard, repo, contact) future sessions will need
