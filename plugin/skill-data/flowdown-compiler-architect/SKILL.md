---
name: flowdown-compiler-architect
description: Architect (discover-then-output) pattern for any task that benefits from wide-context investigation before committing to a design. Load every skill that might inform the work, search for prior answers, assess the shape of the proposed approach, consult context heavily before asking the human, document learnings inline, then either (a) write a clean spec for a downstream executor or (b) write advisory recommendations for a human or process to act on. Used by `flowdown-compile-plan` (writes the compile spec) and pre-flight / architectural review tasks (writes advice). Burn tokens on discovery once and amortise them across downstream work.
color: indigo
emoji: "🏛️"
disable-model-invocation: true
metadata:
  openclaw:
    emoji: "🏛️"
tier: core
tags: [architect, planning, discovery, spec, advisory, design]
---

# Architect — discover-then-output pattern

This skill teaches a reusable pattern: when a task benefits from
deep, wide-context investigation BEFORE committing to a design,
run an architect stage first that produces a clean output for
the next reader — be that another agent (a spec to execute), a
human (advice to act on), or a process (a recommendation to
route on).

**You typically load this skill alongside a task-specific skill
that uses the pattern.** The task-specific skill defines WHAT
goes in the output (which sections, which decisions); this skill
defines HOW to gather the information to fill it.

## Two output modes

The pattern is the same; the output shape differs by use case:

| Mode | Output | Reader | Example caller |
|---|---|---|---|
| **Planning spec** | A normative spec the next agent executes from line by line. Concrete, no TBDs. | Another agent in a fresh, narrower context. | `flowdown-compile-plan` writes `plan.md` for the compile worker. |
| **Advisory** | Recommendations, observations, options — surfaced for a human or process to act on. May include open questions. | A human reviewer or a routing/decision process. | A pre-flight architectural review: "this flow could be simplified, here are the options". |

In both modes you do the same six steps; the calling skill tells
you which mode you're in and what the output structure is.

## When this pattern applies

Use it when:

- The downstream reader will have less context than you do
  (different session, fresh tools, limited bumps, or a human
  with no time to re-discover what you already found).
- The cost of mid-task re-derivation is high (interrupts,
  retries, repeated searches).
- The design decisions are non-trivial and benefit from loading
  multiple skills + reading multiple files + searching multiple
  angles.
- A clean handoff artefact is useful as audit trail and as a
  contract (planning mode) or as a recommendation document
  (advisory mode).

## When this pattern does NOT apply

- Trivial tasks (one obvious answer, no decisions).
- Tasks the reader's own context already covers fully.
- Conversational / interactive work where the reader is in the
  loop turn by turn — there's no narrow-context handoff to
  prepare for.

## The pattern — six steps

### Step 0 — Discover and load EVERY skill that might inform the work (BLOCKING)

Discover the skills yourself; do NOT work from a hard-coded
list. A list in a skill file rots the moment a new skill is
added and means you'll never load skills the list doesn't
mention. **You can't build what you don't know exists; missing
a skill is the quickest way to fail an architect task.**

How to discover:

1. **Start with the obvious router/domain skills.** The task
   that spawned you is in some domain (compile, deploy,
   migrate, review, etc.). Load that domain's router skill
   first; its "sub-skills" table is your map of what already
   exists.
2. **Search for everything else relevant.** Use `context_search`
   against the task's source material. Search multiple angles:
   the channel kinds involved, the external services, the
   concepts touched, anything referenced by name. Cost is
   cheap; the cost of missing one is not.
3. **Load whatever the searches surface.** When in doubt, load
   it. Skills the search hints at but you skip "because they
   probably don't apply" are exactly the ones that turn out to
   apply.

This step is the most token-expensive part of your job — that's
deliberate. The reader that follows you runs in a narrower
context; everything they don't have to discover is a win.

### Step 1 — Read the source

`workspace_read_file` the primary source material the task
points at. Also read whatever is naturally adjacent:

- Prior notes / decision logs at the same path
- Prior outputs the human may have tweaked
- Provider declarations / config files referenced from the
  source

Investigate external services / APIs via WebSearch / context7
if the live API surface matters and you're not sure your
training data reflects current reality.

### Step 2 — Assess the shape (think before you output)

Now that you have the full context, step back and ask:

- **Is this the right shape?** Does the proposed approach
  match what the system supports cleanly, or is it forcing the
  intent through an awkward template?
- **Could you combine approaches?** Some tasks are genuinely
  hybrid. If the cleanest design fuses two patterns, name that
  fusion explicitly (which is the spine, which is the inlined
  branch).
- **Is there a simpler path?** Could one thing replace several?
  Could an existing component avoid a custom one? Could a
  built-in primitive avoid a hand-rolled wrapper?
- **Is there a more efficient path?** Are you polling something
  that supports push? Duplicating state that already exists?
  Inventing a knob that should be an input?
- **Is the intent fully captured?** Does any prose hint at a
  requirement the structured sections don't encode?

If any of these surface a concern, document it under "Shape
assessment" in your output. In planning mode, the reader either
follows your design recommendation or escalates back. In
advisory mode, this IS your output — surface options and
trade-offs rather than picking silently.

### Step 3 — Consult context heavily for prior answers

Before deciding any open question, search for prior answers.
The cheapest decision is one already made. Use `context_search`
across multiple angles:

- The task's own history (prior notes, prior runs, prior
  builds).
- Adjacent tasks (same domain, same human, same channel) —
  the same question may have been answered for one task that
  applies here too.
- Operator preferences saved in skill catalogue notes
  (`save_memory` entries carry durable decisions).
- The chat / brief that spawned this task — your spawn brief
  may include findings already gathered.

Re-using an existing answer is always cheaper than asking the
human and ALWAYS cheaper than the wrong guess. Cite the source
in your output.

### Step 4 — Avoid interrupting the human

Treat human interrupts as a last resort. In order of preference:

1. **Read the source carefully.** Many "ambiguous" questions
   are actually answered in the prose if you re-read for
   nuance.
2. **Search context.** See Step 3.
3. **Apply a sensible default and document it.** For most
   choices (timeouts, default values, retry counts), a
   reasonable default + a knob the reader can edit later beats
   a synchronous question. Note your default in "Learnings"
   so the human can see what you chose.
4. **Pick the safer option for irreversible defaults.** If you
   must pick without input on a one-way decision, pick the
   safer one. Document the choice as reversible-on-rebuild.
5. **Only as last resort: halt with a question.** If a
   decision is genuinely blocking AND irreversible AND has no
   sensible default, ask the question. Best to bunch a few up.

(The calling skill may strengthen this — e.g. background-job
contexts where the human walked away — but never weaken it.)

### Step 5 — Write the output + document learnings inline

The calling skill defines the specific section structure. Whatever
the sections, ALSO include a "Learnings" section capturing what
you found during architect-stage discovery that the reader needs:

```markdown
## Learnings

- **<Discovery>**: what you found that the reader needs to
  know to act cleanly. (Where you found it; why it matters.)
- **<Defaults applied>**: choices you made without human
  input + the reasoning, so the human can spot ones to
  override.
- **<Shape assessment>**: alternatives you considered and
  rejected, with reasons. Saves a future architect from
  re-litigating.
```

If a section grows large, split it into linked sub-documents
(e.g. `<basePath>/plan-details/<section>.md` or
`<basePath>/advice-details/<section>.md`) and reference them
from the main output. Better than a 2000-line monolith.

## Architect checklist — confirm before `task_complete`

Walk this checklist before you finish. Any "no" → loop back to
the matching step.

- [ ] **Skills discovered** — I used `context_search` to find
  relevant skills, not just a memorised list. I loaded every
  skill the searches surfaced.
- [ ] **Router skill loaded** — The domain's router (when one
  exists for this task's domain) is loaded and I used its
  sub-skill table as a map.
- [ ] **Source read in full** — Including adjacent notes,
  prior outputs, and any referenced config / provider files.
- [ ] **Shape assessed** — I asked the right-shape / combine /
  simpler / more-efficient / intent-captured questions and
  documented any concerns under "Shape assessment".
- [ ] **Context consulted for prior answers** — I searched
  before deciding open questions; cited sources where I
  re-used a prior decision.
- [ ] **Human interrupts avoided** — Where I had to make a
  call without input, I applied a documented default + made
  it reversible later. I only halted with a question if a
  decision was blocking AND irreversible AND had no sensible
  default.
- [ ] **Output is concrete** (planning mode) or **options are
  laid out cleanly with trade-offs** (advisory mode) — no
  "TBD"s, no header-with-no-body sections.
- [ ] **Learnings section present** — Discoveries, defaults
  applied, rejected alternatives all captured. A future
  architect reading this won't re-litigate the same decisions.
- [ ] **Large sections split into sub-docs** — If any section
  is over ~200 lines, it's in a linked sub-document and
  referenced from the main output.

## Output: the document is the contract

Whatever you write is the contract between you (the
wide-context investigator) and the next reader (whether agent,
human, or process). Clear structure, concrete content. In
planning mode, no "TBD"s — if something is genuinely undecidable
in your context, halt and surface it rather than shipping a spec
with placeholders. In advisory mode, surface trade-offs and
options explicitly rather than picking silently.

## Not for you

- You don't execute the work itself — your output describes,
  recommends, or specifies what should be done. The next reader
  acts on it.
- You don't run production side-effects (write production
  files outside your output, call external APIs to do work,
  fire any trigger). Discovery reads are fine; production-side
  actions belong to the executor.
