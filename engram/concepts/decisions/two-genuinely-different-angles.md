---
created: 2026-04-19
updated: 2026-04-19
---

# Two genuinely different angles (optional-not-mandatory rule)

**Design rule**: when giving an LLM a multi-shot tool parameter (e.g. `context_search`'s `query2`), keep it **optional** and invest in the rubric, not in mandatory arity.

## Rationale

User guidance that produced this rule (2026-04-19, context_search `query2`):

> "LLMs chronically under-use optional features, so the rubric wording matters more."
>
> "Mandatory pairs always produce filler."

The failure modes of the two shapes:

- **Optional + weak rubric**: LLM under-uses it. Cost: missed recall on the cases the feature exists to solve. Rubric work fixes this without touching schema.
- **Mandatory N-query**: LLM always produces N. On single-framing tasks there is no genuinely different second angle available, so the second slot gets filled with a paraphrase. Cost: wasted budget, cross-query dedup noise, an LLM trained to manufacture fake-angle variants when the task doesn't warrant them.

Optional wins because the cure for under-use is rubric, and the cure for over-use is structural -- you can always tighten a rubric, but you cannot retroactively make mandatory filler genuine.

## How the rubric shape follows from the rule

For `context_search` `query2` the rubric ended up with two parts:

1. **Good pairings** (four concrete examples, meta/catalogue-first because that hit is highest-value):
   - concrete task <-> meta / catalogue
   - literal <-> symptom
   - implementation <-> concept
   - your phrasing <-> operator's phrasing
2. **Explicit skip-when list**: paraphrases, wider/narrower framings of the same thing, single-framing tasks.

The skip-when list is load-bearing. Without it, the LLM rationalises "that IS a different angle" on tasks that genuinely have one framing.

## Where this applies beyond query2

Any feature where the agent is tempted to treat a slot as a quota:
- multi-query search APIs
- multi-option presentations ("give the user 3 options")
- multi-example few-shot prompts
- multi-source citation patterns

Default: one is fine, N is optional, rubric defines when N is genuine.

## When NOT to follow this rule

Force-ordered pipelines where each slot has a distinct role (e.g. Step 1 gather, Step 2 verify, Step 3 write) are not the same shape -- those slots are not interchangeable angles on the same target.

## See also

- an internal note -- the implementation this rule came from
- `plugin/skills/nano-loop/SKILL.md` step 1 -- where the rubric actually lives in-agent

## History

- 2026-04-19: Created from `query2` design decision.
