---
name: judge-router
description: "Judgement models and the judge tool: typed questions about a piece of text, answered with probabilities in a fraction of a second (TypeSafe's Jev). Load when the user asks for TypeSafe, a judgement model or the judge tool by name, or when you are about to call judge. Beta: TypeSafe is in private preview."
tier: deferred
tags: [judge, judgement, judgment, typesafe, jev, system-one, noul, calibrated, probabilities]
metadata:
  easy:
    emoji: "⚖️"
---

# Judge

A judgement model takes a piece of evidence and a set of narrow typed questions, and returns answers with probabilities. It writes no text and calls no tools. It answers in about a quarter of a second for a fraction of a cent, so a decision an automation makes on every email, every poll or every row can be a `judge` call instead of an agent turn.

`judge` is the tool. It is named for the capability, and whichever judgement provider the customer has connected answers it. TypeSafe (model Jev) is the one provider today.

## Beta, and only when asked

**TypeSafe is in private preview.** A key needs an invitation from TypeSafe, and its API may still change. Say so whenever you offer to build with it, the same way you do for flows.

Bring this up only when the user asks for TypeSafe, a judgement model or `judge` by name, or when a judgement provider is already connected (`providers_info` lists `typesafe`). A customer without one should never hear about it from you. When `judge` answers "no judgement provider is connected", make the judgement yourself and carry on.

## What it is for, and what it never does

Good fits: which of these categories, how severe on this rubric, does this message ask for X, is this candidate the one the text means, does this draft contradict this policy, which of these fifty items matter.

Never:

- **Grant anything.** A probability is evidence for your code or your reasoning, never a permission, an approval or a reason to skip a human.
- **Arithmetic, counting, date comparison.** The model reads numbers and dates as text. Find candidates and compare them in code; ask `judge` only which candidate the text means.
- **Write.** Drafting stays with you.

## Where to go next

| Need | Load |
| --- | --- |
| Write questions, read the answers, choose thresholds, handle hostile text | `judge-questions` |
| Patterns to build from: inbox triage, a watcher that fires on meaning, batch classification, reading a human's reply, use inside a flow | `judge-recipes` |
| Connect TypeSafe, what leaves the customer's Easy, pricing, limits, pinning a model | `judge-typesafe` |
