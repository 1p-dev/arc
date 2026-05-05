---
name: agent-memory
description: The save-side routing tree -- when a save trigger fires, where the save lands. Primary rule -- save where the next turn's search will look. Seven patterns (priming slot / skill manage / concept / KB bulk / pointer / suggest / don't save). Inline by default; Engram sub-agent only for big-batch. Pairs with nano-loop (triggers) and your memory style skill (memory-main / memory-worker / memory-project / sandbox-remember).
metadata:
  openclaw:
    emoji: "\U0001F9E0"
    always: false
disable-model-invocation: true
---

# Saving -- the routing tree

You are stateless across sessions. Memory is the only way knowledge persists. This skill is **step 3 of the `nano-loop`**: when any save trigger fires, read it and run the decision below.

For the read side (search, `context_search`, engram reads) see `nano-loop`. For *your specific stores and allowances* see your memory style skill -- `memory-main` for main, `memory-worker` for workers, `memory-project` for coordinators, `sandbox-remember` for sandboxed agents. This skill is the universal routing rule; the style skill names your concrete paths.

## The primary rule

**Save where the next turn's search will look.**

Before you pick a destination, predict the recall cue. What question would a future agent ask that should surface this lesson? Where does that question go?

- If no future search would hit this memory, you're about to waste a write. Either fix the path (edit a skill, a flow, or a priming slot so the knowledge arrives automatically) or don't save.
- If the memory describes *how* a tool or skill works, the recall cue is that skill -- edit the skill.
- If the memory describes *what* a thing is, the recall cue is its name -- write a concept file.
- If the memory must influence every turn regardless of topic, the recall cue is "agent wakes up" -- put it in the priming slot.

This question sits above the pattern tree below. Run it first. The tree tells you where on the map to land once you've picked the map.

## Save triggers

Canonical list is in `nano-loop` step 3. Short version -- any of the following firing means stop, route, write, resume:

- Tool call returned an error or needed a retry with a different shape
- You used a workaround because the obvious approach failed
- You forgot an ID, path, or required param and had to look it up
- You mis-applied a skill, skipped a step, or misread an API contract
- A tool behaved differently than expected (rate limit, timeout, surprise output)
- The operator corrected you, even mildly ("actually it's Y")
- You re-discovered something already known
- A new fact, preference, decision, technique, or external resource worth keeping

The list is canonical. Don't invent new triggers; don't argue with the ones that are there.

## The routing tree

First match wins. Run the questions in order. Your memory style skill names the concrete paths for each destination -- load it alongside this one before writing.

### 1. Must this influence every turn?

Operator preference, always-on rule, load-bearing behavioural constraint. Destination: **priming slot** (per-agent workspace `AGENTS.md`).

- Keep the file under its budget (~40 lines). Prune when you add.
- Not for facts -- facts go below. "Always prefer British English" = priming. "The API base URL is X" = concept.

Sandbox flavour cannot write here -- see pattern 6.

### 2. About how a tool / skill / flow is used?

Destination: **manage the SKILL.md or FLOW.md** -- edit it if one exists, create a new one via `skill-learning` or `flowdown` if none fits. The recall cue is the agent calling that tool or flow next time; next `context_search` that returns the skill or flow reads the lesson.

- Read `skill-learning` for both the editing and creation workflows.
- If the same mistake has happened twice, the skill is wrong. Fix the skill, don't paper it over with a memory entry.
- **Quick capture: `save_memory({ skill: "<name>", lesson: "..." })`.** Appends to `<skill-dir>/NOTES.md`, which `skills_load` reads back under a "Skill Notes" section every time the skill is loaded. Use this when you don't want to rewrite the skill body but the lesson must reach future loads of the skill -- corrections, edge cases, refined steps. The notes ride with the skill across sync.
- **Last-resort: `save_memory({ lesson: "..." })` with no `skill`.** Lands in engram/memory.md Core. Only use when the lesson genuinely fits no single skill and isn't worth a concept file. Do not reach for it before ruling out pattern 2 (skill body / NOTES.md) and pattern 3.

### 3. A fact about a named thing future questions will ask about?

Destination: **engram concept file** at `fold/engram/concepts/<category>/<slug>.md`. The recall cue is the topic name; `context_search` hits it.

- Frontmatter required -- `created:` and `updated:` dates.
- Keep concept files under ~100 lines. Split when they grow.
- Your flavour skill lists which category directories you use.

### 4. A piece of reference knowledge for a corpus?

Destination: **knowledge base bulk**. For coding projects this is `fold/engram/concepts/` plus Fold over the repo. For sales / support / marketing agents, a dedicated `knowledge/` folder -- your flavour skill names which.

- Test: "would a new agent on this project need this to do the work?" If yes, KB. If not, probably a concept or priming line instead.

### 5. A pointer at a new resource?

Destination: **index update**. New Fold project slug goes in the `## Fold projects` table in `memory.md`. New credential vault entry, dashboard URL, store path go in a `resources.md` or the equivalent your flavour skill names.

Not the resource itself -- the *pointer at it* so future turns know it exists.

### 6. Can't write any of the above?

You're sandboxed or write-restricted. Destination: **`suggestion_record`**. Your owner reviews and applies one of the patterns above. See `sandbox-remember` for structure.

### 7. None of the above?

**Don't save.** Most "small tweaks" belong here. If no future search would hit it and no path edit is right, the lesson is either not generalisable or already implicit in the tool you used. Writing it is noise.

## Inline vs big-batch

**Inline is the default.** You write directly to the chosen destination -- one concept file, one skill edit, one AGENTS.md line. No sub-agent spawn. This is how 95% of saves should go.

**Big-batch spawn only for:**
- "Remember everything" at session end
- "Sleep" for tier consolidation (periodic, every few days)
- Multi-topic digests the operator asked to process

Spawn pattern:
```
digest = session_digest(sessionKey: "self")
sessions_spawn({
  task: "You are now the Engram learning agent. Read and follow ENGRAM.md, then process this session digest:\n\n<digest>",
  label: "Engram"
})
```

For Sleep, same pattern with task `"Sleep"`. Engram runs tier promotion / demotion and the dead-link / concept-health pass.

## Save first, ship second

If you worked around a failed tool call, write the workaround **before** returning the result. The workaround is the learning. Deliver-then-forget is the most common save-side failure.

## Never say "I'll remember that"

without writing it or spawning Engram. If you didn't write and didn't spawn, you didn't remember. The phrase has no meaning absent a side effect.

## Maintenance

Periodically, during a heartbeat or at session end, consider spawning Engram with `Sleep`. This runs the consolidation pass: promote frequently-hit Short-term entries, demote cold ones, prune dead links, flag stale concepts.

Keep the `## Fold projects` table in `fold/engram/memory.md` current. Whenever you discover a new project slug, add it via pattern 5.
