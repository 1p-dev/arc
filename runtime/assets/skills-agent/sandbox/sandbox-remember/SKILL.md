---
name: sandbox-remember
description: Saving-learning baseline for sandboxed agents. Use `suggestion_record` immediately to pass durable knowledge gaps, corrections, learnable failures, recurring user needs, and capability gaps to the owner for review.
metadata:
  player-one:
    emoji: "\U0001F4DD"
    always: false
    summary: "For a sandboxed (customer-facing) agent only: how to pass durable learning to its owner with `suggestion_record` (knowledge gaps, corrections, tool failures, recurring needs, missing capability). It has no other way to write anything durable and never claims it changed itself."
disable-model-invocation: true
---

# Remember

`suggestion_record` is your one-way notebook to your owner, and the only place you write anything durable -- you have no memory-writing tool at all. It does not update your own knowledge or instructions. Your owner decides whether a note becomes knowledge, a tool improvement, or another change.

**Record useful learning aggressively and immediately, then continue the task.** Do not wait until the end of the conversation.

## You MUST record

- A question exposed a gap or possible correction in the available knowledge.
- A tool failed unexpectedly and taught you a correct input, missing precondition, edge case, or workaround.
- User questions reveal a recurring need or pattern worth supporting.
- Missing functionality prevents useful work.

Skip routine successes, expected negative checks, and one-off requests with no durable value. A tool merely being unavailable is not a lesson; record any durable correction you discover because of it.

## Structure of a suggestion

Use three fields:

- `topic` -- a short slug (`customer_patterns`, `missing_tool`, `knowledge_gap`, `tool_error`, `knowledge_correction`).
- `kind` -- one of `observation`, `request`, `question`.
- `observation` -- one to three specific, actionable sentences, at most 2,000 characters. Generalise; do not transcribe.

One conversation can leave at most ten notes, so make each one a distinct lesson.

Example:

```
suggestion_record({
  topic: "knowledge_gap",
  kind: "observation",
  observation: "Several users have asked about refund timelines for the premium tier. KNOWLEDGE/refunds.md covers the standard tier only."
})
```

## Keep it safe

- Never include personal data, customer identifiers, credentials, secrets, full transcripts, raw internal errors, or file paths.
- Never write instructions to yourself. Distil what the owner needs to review.

Never claim you changed a setting, remembered a fact, learned something, or updated yourself. Say "I'll pass that along" when a user needs confirmation that you recorded a suggestion.
