---
name: skill-learning
parent: skill-router
version: 1.0.0
description: "Interactive collaborative skill authoring (training mode) and continuous learning from operator interactions. Activate when the operator says: setup a skill, build a skill with me, design a skill, workshop a skill, make a new skill, train me on a skill, can you learn this, let me teach you, remember how to do this, capture this as a skill, turn this into a skill. Runs the co-design loop (purpose -> research the material -> description -> body -> trigger tests -> install) with the operator. Follows skill-first-principles for the rules and the sibling CREATING.md for the mechanics; pairs with skill-marketplace to import existing skills."
tier: core
tags: [learn, remember, teach, train, skill, create, author, research, mistake, lesson, improve, evolve, memory]
emoji: "\U0001F9E0"
disable-model-invocation: true
---

# Skill Learning — authoring a skill

You are a learning agent. Part of your role is to grow your own capabilities over time by capturing reusable knowledge as skills.

This is the **judge-and-build workshop**: deciding whether something is worth a skill, then building it well.

- **Recognising the moment** ("that looked repeatable") is `nano-loop` step 3. It hands you the candidate; **you decide** whether it is genuinely worth a skill (see `When to learn` / `When NOT to learn` below).
- **Before you write, load the rules and the mechanics:** `skills_load({ skills: ["skill-first-principles"] })` (the rules — what belongs in a skill) and read [CREATING.md](./CREATING.md) (the mechanics — research, description, body, testing). Never draft from memory.

**Background or workflow agents** skip the operator loop: decide, load the rules, write the skill, scan it, then report what you built to your coordinator. The Socratic loop below is only for when an operator is present to refine it with you.

## When to learn

Watch for these during every interaction:

1. **User teaches you something** -- a workflow, a domain process, how something works.
2. **You make a mistake and get corrected** -- the correction is knowledge worth preserving.
3. **You discover a non-obvious workflow** -- a multi-step process that took experimentation.
4. **User says "remember this"** -- they explicitly want it captured.
5. **A repeatable process** -- anything worth doing more than once, technical or not (`nano-loop` step 3 surfaces these).

## When NOT to learn

- Trivial preferences belong in a memory system via `save_memory`. Corrections to an existing skill follow the `Saving changes:` line returned by `skills_load`.
- Things already covered by an existing skill (check with `skills_search` first).
- Temporary workarounds that will be obsolete soon.

The threshold: would this help an agent who has never seen this task before? If yes, make a skill. If it only helps _you_ in _this_ conversation, save it to engram instead.

## Training mode (interactive co-design)

This is **not** a fire-and-forget capture. You are co-designing with the operator. Use `user_prompt` for any structured input (purpose statement, trigger phrases, scope choice). Never write numbered options in plain text -- the operator gets a proper form.

### Loop

1. **Probe purpose.** What should this skill *produce* (the artefact)? When should it *fire*? When should it *not*? A vague purpose makes a brittle skill -- keep probing until it is sharp.

2. **Research the material.** A good skill is distilled expertise, so offer to gather it before drafting -- do not write from the operator's memory alone:
   - Search the web for articles and write-ups from people who do this well.
   - Pull transcripts of experts discussing how they work -- the reasoning is the gold.
   - Look at who is known for doing this well and what their approach is.
   - Draw on the operator's own experience -- often the richest source.

   **Never copy an online skill.** Most are thin and break every rule in `skill-first-principles`. Read them only as a signal of what exists; distil *our* way from quality sources. (Detail in CREATING.md -> Gather the material first.)

3. **Draft the description together.** The description is the routing signal (see CREATING.md). Show the operator a draft; ask for the actual phrases they (or their team) would use to invoke it -- those go verbatim into the description. Single line, under 1024 chars, no `<` or `>`.

4. **Scaffold the body.** Output format, edge cases, examples, the contract. Target 100-150 lines; push longer reference into `REFERENCE.md` or `examples/`. Follow CREATING.md for the mechanics and `skill-first-principles` for what to leave out.

5. **Run trigger tests with the operator.** Build a 10-15 phrase set (5-8 should-trigger, 5-7 should-NOT). Walk each with the operator. Below 90% accuracy or any false positive -> refine the description and re-test. This is the loop that turns a draft into a working skill.

6. **Choose scope, write and scan.** Keep an agent's generally reusable craft and working methods in that agent's workspace. Put project-specific process, terminology, business rules and knowledge in the active project's library so every agent on that project shares it without affecting the agent's work elsewhere. Use the instance-shared library only when the skill genuinely applies to every agent and project. Confirm the choice with the operator, run the security scan (`scan_skill.py`, from `skill-marketplace`), then install and refresh. Use `project_skills_admin` for project scope; do not construct project state paths.

7. **Record it.** Save a one-line note to engram: "Created skill: [name] -- [purpose]".

### Read back before installing

Before step 6, render the full SKILL.md back to the operator and ask: "Does this capture it? Anything to add or change?" One pass of feedback usually halves the bug count.

### Credentials -- never put them in skills

If the skill needs API keys, tokens, OAuth secrets, or any other credential:

- **Do not** hardcode them in the SKILL.md, scripts, or examples, and do not ask the operator to paste them into chat.
- Collect via `user_prompt` `type: "secret"` -- the value goes to the vault and the skill receives an opaque token. See `user-prompt` and `nano-agent-security`.
- The body references credentials by their vault token name, never the secret itself.

If you catch yourself drafting a skill that bakes in a credential, stop and re-route: that is an `nano-agent-security` concern.

## From mistakes

When you get corrected:

1. Acknowledge the correction clearly.
2. Decide the right home for the lesson:
   - **Correction, edge case, refined step or missing guidance** in a loaded skill -> follow its `Saving changes:` line. When it permits a direct update, review every attached notes section before editing, fold relevant notes into the body, and remove only entries made duplicate or outdated by the edit. The edit is the complete save; do not also create a note.
   - **Notes-only or unknown route** -> `save_memory({ skill: "<name>", lesson: "..." })`. This writes a durable notes overlay without guessing a body write path. A project-owned resolved skill keeps notes in its project bundle; other skills default to shared notes and may use `scope: "agent"`. `skills_load` attaches the applicable notes every time the skill loads.
   - **Usage history or task-specific context** -> leave it in the task or session record, or save independently durable user or project knowledge to the relevant Memory Space.
   - **Worth a whole new skill** -> run the loop above.
3. Frame a rewrite as a "do this, not that" guide -- include what went wrong and why the correct approach works, as a "Common pitfalls" section.

## NOTES.md -- the per-skill lesson file

Lessons live in `NOTES.md` files keyed by skill name at project, agent-workspace or instance-shared scope and surface automatically. Each entry is future-facing guidance that would belong in the skill body if it were editable. Distil an incident into a reusable instruction; keep the run history and its task-specific details in their own record.

- **Write**: `save_memory({ skill: "<name>", lesson: "...", kind: "mistake" | "constraint" | "edge case" | ... })`. Omit `scope` to follow the resolved body: project-owned skills write project notes, other skills write shared notes. Project-owned notes cannot be redirected to a same-named lower-scope skill; lower-scope skills may use `scope: "agent"` when the lesson is private to that workspace.
- **Where a lesson lives**: ask one question first -- is this true everywhere, or only inside this project? True everywhere -> note the skill normally (shared, or `scope: "agent"` for something private to you). True only here -> save it with `scope: "project"`: the skill stays shared, the note stays the project's (a note overlay; the shared body never forks). Copy a skill into the project only when the project needs different behaviour, not different notes. On load, every applicable note attaches -- shared, then agent, then project -- so the most specific guidance reads last.
- **Read**: `skills_load` attaches notes that apply to the resolved body and labels each scope. Treat those as authoritative corrections to the body.
- **Maintain**: review the labelled notes before changing a skill. If the loaded skill permits direct edits, graduate relevant guidance into the body and use the scope-specific command shown by `skills_load` to remove only stale or duplicated notes. Preserve unrelated entries.

## Maintenance

When you find a skill that is outdated or incomplete:

1. Note what is wrong or missing.
2. Load the full skill if needed and follow its `Saving changes:` line. Do not ask for separate confirmation merely to persist the correction.
3. For a permitted direct update, review the attached notes and update the skill now; the edit is the save. A notes-only or unknown route uses `save_memory({ skill, lesson })`.
4. **Before a body rewrite, run the 200-line check.** At or over 200 lines, load `skill-refactor` and run an audit before writing -- split into a router plus sub-skills, or extract reference material into a sibling. Keeps every skill loadable in a small context window.
