---
name: skill-refactor
parent: skill-router
description: "Audits an existing SKILL.md and proposes a refactor when it has grown too large or grown distinct mutually-exclusive branches. Activate when the operator says: refactor this skill, split this skill, this skill is too long, break this skill out, turn this into a router, my skill is bloated, audit this skill -- or whenever a skill being saved/edited is at or over 200 lines. Produces a router-plus-sub-skills proposal; never auto-applies. Operator vetoes or accepts before any file is written."
tier: deferred
tags: [skills, refactor, router, audit, split, progressive-disclosure, maintenance]
metadata:
  openclaw:
    emoji: "✂️"
disable-model-invocation: true
---

# Refactor Skill

Audit a SKILL.md, decide whether it should split, propose the split, let the operator accept or veto. Never write files without an explicit go-ahead.

## When to run

- Operator explicitly asks to split / refactor / "router-ise" a skill
- A skill being **saved or edited** is at or over **200 lines**
- A skill has grown distinct **mutually-exclusive branches** (create vs edit vs convert; install vs sync vs package; etc.) that rarely fire together
- A skill repeats large blocks (API contracts, tool tables) that only matter for one branch

The 200-line threshold is a heuristic, not a law. A 300-line skill with one tightly coupled flow can stay; a 180-line skill with three independent modes might still split. The shape matters more than the count.

## Audit -- what to look for

Read the target SKILL.md and answer these:

1. **Line count.** Note total lines (frontmatter + body). Flag at >=200, strongly suggest at >=400.
2. **Branch shape.** List the top-level sections. Are they sequential steps of one flow, or independent modes the operator chooses between? Independent modes are split candidates.
3. **Mutually exclusive context.** For each branch, what fraction of the file does the operator actually need loaded for that branch? If a "create" call only uses 30% of the file and the other 70% is for "install" and "package", that's wasted context every time.
4. **Repetition.** Are large blocks (procedure tables, API contracts, validation rules) that only apply to one branch sitting in the main body? They belong in a sub-skill.
5. **Cross-cutting rules.** Are there invariants (naming, security, format constraints) that apply to *every* branch? Those stay -- they are the reason the parent exists.
6. **Existing supporting files.** Does the skill already use progressive disclosure (e.g. `REFERENCE.md`, `CREATING.md`)? If yes, splitting further may just shuffle the same problem.
7. **Inbound references.** `grep` other SKILL.md files (and `plugin/docs/`, `engram/concepts/`, `nano-loop`, the routers) for the skill name. Note who points at it -- the refactor must preserve those entry points or fix them up.

## Decide -- split or trim?

Three outcomes. Pick one before proposing.

### Outcome A: keep as-is (no refactor)

Choose when:
- One tightly coupled flow, even if long
- Branches are sequential, not mutually exclusive
- Already using progressive disclosure effectively

Tell the operator: *"At N lines this is on the upper end, but the structure is one coherent flow -- splitting would add indirection without saving context. Recommend leaving it."*

### Outcome B: trim (extract supporting files, keep one skill)

Choose when:
- Long but one logical unit
- Has heavy reference material (API tables, format specs, examples) that doesn't need to load up-front
- Existing supporting-file pattern (e.g. `REFERENCE.md`) can absorb the bulk

Propose: keep `SKILL.md` as the routing/decision layer (target 100-150 lines), move detailed reference into a sibling file with an intention-revealing name (`REFERENCE.md`, `CREATING.md`, `<topic>-patterns.md`). The SKILL.md links to the sibling at the right moment.

### Outcome C: split into router + sub-skills

Choose when:
- Multiple distinct mutually-exclusive branches
- Each branch could be invoked independently
- Loading the whole thing for one branch is wasteful

Propose: turn the existing skill into a thin router (read-only map + triage), and break each branch into its own sibling skill at the same `plugin/skills/` level. The router stays `tier: core` if the original was; sub-skills become `tier: deferred` and get loaded via `skills_search` when their branch fires.

## Propose -- format the operator sees

Always show the operator this structure before touching any file. Use `user_prompt` for the accept/veto.

```
## Refactor proposal: <skill-name>

**Current:** N lines, M top-level sections
**Recommendation:** <Outcome A / B / C>
**Reasoning:** <one or two sentences>

<For Outcome B or C, show the proposed file layout:>

Before:
  plugin/skills/<name>/
    SKILL.md           (N lines)

After:
  plugin/skills/<name>/
    SKILL.md           (~120 lines, router/decision)
    REFERENCE.md       (extracted: API contracts, sources X-Y)
    CREATING.md        (extracted: authoring flow, sources P-Q)
  plugin/skills/<new-sub-skill>/
    SKILL.md           (extracted from sources A-B; tier: deferred)

**Inbound references that need updating:**
- plugin/skills/work-router/SKILL.md:78  (mentions <name>)
- plugin/skills/nano-loop/SKILL.md:85    (mentions <name>)

**What the router/parent retains:**
- Cross-cutting rules: <list>
- Triage table pointing at: <list>

**What moves out:**
- <branch 1>: -> <new file>
- <branch 2>: -> <new file>

Accept? [yes / veto / modify]
```

If the operator vetoes, stop. Do not write anything. Save a one-line note to engram if the reason is interesting ("operator vetoed split: branches are sequential not parallel, my read was wrong").

## Apply -- only after explicit accept

If accepted:

1. **Sub-skills first.** Create each new sub-skill directory with its SKILL.md. Use the same frontmatter shape as the parent (inherit `tags`, set `tier: deferred`, write a description that matches the branch's trigger phrases). Keep each sub-skill under 200 lines -- if any new sub-skill itself exceeds 200, that is a sign the split needs another pass.
2. **Rewrite the parent.** Reduce to router + cross-cutting rules + triage table. No workflows. No operator loops. Pure read-only map.
3. **Fix inbound references.** Update each file in the inbound list to point at the new sub-skill (or to the router with a note about which sub-skill handles the branch).
4. **`skills_refresh`** so the runtime search index picks up the new files.
5. **Engram note.** Save a one-line note: "Refactored skill-name into router + N sub-skills -- <one-line reason>".

## Constraints

- **Never auto-apply.** Always propose, always wait for accept.
- **Preserve directory names.** If `skill-name/` exists, the router stays at `skill-name/SKILL.md`. New sub-skills go in *new* directories at the same level. Renaming the parent breaks every inbound reference.
- **Preserve frontmatter contract.** `name`, `description`, `tier`, `tags`, `disable-model-invocation` -- these are part of how the system loads and routes skills. Don't drop fields without checking what reads them.
- **Sub-skill descriptions must be invocable.** Each new sub-skill needs trigger phrases in its description -- the operator (or another agent) needs to land on it via `skills_search`. A sub-skill nobody can find is dead weight.
- **Cross-cutting rules stay in the router.** Naming conventions, security rules (no credentials in body), format constraints (single-line description), the 200-line check itself -- these are facts about *all* skills, not any one branch. Leaving them in only one sub-skill orphans them when other branches need them.
- **Refactor is for shape, not content.** Do not rewrite procedures while splitting. Move text verbatim where possible. A refactor that also rewords introduces two changes at once and makes review impossible.

## Anti-patterns

- **Splitting a coherent flow into per-step skills.** Steps of one flow belong together; the loop is the unit, not the step.
- **Creating a sub-skill that just defers to another sub-skill.** That's an extra hop with no decision in it.
- **Leaving the parent as a workflow.** If the parent still has procedures after the split, the split was incomplete -- the procedures belong in a sub-skill.
- **Splitting to hit a line count.** 199 lines of one tight flow is fine. 220 lines of three independent modes is not. Shape over count.
- **Forgetting the inbound references.** A split that breaks `nano-loop` or `work-router`'s links to the old name silently degrades the whole system.

## Pairs with

- `skill-router` -- read the cross-cutting rules there before proposing; the refactor must preserve them.
- `skill-learning` -- the create/edit flow that produced the bloat in the first place. Its Maintenance section calls into this skill.
- `skill-marketplace` -- imports existing skills; runs `skills_refresh` after an install.
