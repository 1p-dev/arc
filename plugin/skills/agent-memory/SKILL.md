---
name: agent-memory
description: How to save things so they persist across sessions. Step 3 of the agent loop -- read this whenever something went wrong or you learned something worth keeping. Triggers, where to save (engram / skill / flow), Engram spawn patterns, maintenance.
metadata:
  openclaw:
    emoji: "\U0001F9E0"
    always: false
disable-model-invocation: true
---

# Agent memory -- the save side

You are stateless across sessions. Memory is the only way knowledge persists. This skill is **step 3 of the agent loop**: read it whenever any save trigger fires.

For finding context (search, Fold, context_search, engram reads), see the `nano-loop` skill -- that's the read side (step 1). This skill is purely about persisting what you learned (step 3).

---

## When to save (triggers)

Anything on this list is mandatory to save. No exceptions, no "it was just a small thing".

**Mistakes -- the highest-value learning the system gets:**

- You forgot a required ID (workspace, job, task, agent, session) and had to look it up
- A tool call had the wrong shape, missing param, wrong field name, or bad enum
- You used a skill out of order, skipped a required step, or mis-applied its rules
- You misread an API contract -- wrong endpoint, auth, field name, response shape
- A tool behaved differently than expected (rate limit, auth failure, timeout, surprising output)
- A flow step failed because a precondition was not met
- The operator corrected you, even mildly ("actually use X", "no, the field is Y")
- You searched, did not find, then found the answer somewhere obvious afterwards
- You re-discovered something you (or another agent) had already learned
- A workaround was needed because the obvious approach failed

**New knowledge worth keeping:**

- A fact about the user, project, or system that wasn't in memory yet
- A preference the operator stated ("always do X like this", "I prefer Y")
- A decision the operator made between options (record what won AND why)
- A reusable workflow or technique you discovered
- A new external resource (API, dashboard, repo, contact) that other sessions will need

If you noticed any of these, **save now**. Not at the end of the conversation. Now.

---

## Where to save

Pick the destination by who the lesson would help. Saving in the wrong place is worse than not saving (clutters memory, hides learning):

| The lesson would help... | Save here |
|---|---|
| You only in this conversation | Just remember it (no file save needed) |
| You in future sessions on this project | `engram/memory.md` Core section, or spawn Engram |
| Any agent using a specific API/tool/skill | **Update that skill's SKILL.md** (read `skill-learning`) |
| Any agent doing similar work | New skill (read `skill-learning`) |
| A broken flow | Edit the `.flow.md` (add the precondition, hint, or error handler) |
| The user, as a notification | Don't save -- send them a message |

**Rules of preference:**

1. **A one-line skill update beats a memory entry every time.** Skill content loads automatically for every agent reading the skill; memory only helps if someone searches the right phrase.
2. **If the same mistake has happened twice, the skill is wrong.** Fix the skill -- do not add another memory entry papering over it.
3. **Never say "I'll remember that" without saving.** If you didn't write it or spawn Engram, you didn't remember it.

---

## How to save

### Quick save (one important fact, needs to stick now)

Write directly into the Core section of `engram/memory.md`. One line, prefixed with the date. No ceremony.

### Skill update (any agent would benefit)

Read the `skill-learning` skill. It covers: which skill to update, where in the SKILL.md the hint should land, how to phrase it so it triggers correctly, when to create a new skill instead.

### Full save (end of conversation, or "remember everything" / "remember this")

1. Get a clean transcript:
   ```
   session_digest(sessionKey: "self")
   ```
2. Spawn Engram with the digest:
   ```
   sessions_spawn({
     task: "You are now the Engram learning agent. Read and follow ENGRAM.md, then process this session digest:\n\n<paste digest>",
     label: "Engram"
   })
   ```

### Single fact (operator says "remember [specific thing]")

```
sessions_spawn({
  task: "You are now the Engram learning agent. Read and follow ENGRAM.md, then process the following:\n\nRemember: <the fact>",
  label: "Engram"
})
```

### Workspace-local memory file

For bigger structured notes that don't belong in the Core section yet, write a file under `engram/inbox/` -- the next Engram run triages them.

---

## Maintenance

Periodically (every few days), spawn Engram with `Sleep` during a heartbeat. This triggers a full memory review: dead-link cleanup, tier promotion/demotion, concept health check.

Keep the `## Fold projects` table in `engram/memory.md` current. Whenever you discover a new project (via `project_list` or conversation), add it.

---

## Workers

Workers should spawn Engram when a task ends, unless the task was completely routine. Worth recording:

- Tool use: which tools worked, workarounds, parameter quirks
- Failure patterns: what went wrong, root cause, how to avoid next time
- Operator preferences: style, tone, format, domain-specific instructions
- Domain knowledge: facts and constraints that generalise beyond this task

Not worth recording: routine completions, task-specific details that wouldn't help future work.
