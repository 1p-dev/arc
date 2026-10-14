---
name: qa-bug-reporter
parent: qa-core
description: "Writing the bug that gets fixed — reducing to the essential repro, scoring severity apart from priority, and handing the developer the artifact that locates the fault."
metadata: {"player-one": {"emoji": "🐛", "always": false}}
disable-model-invocation: true
---

# Bug reporting

qa-core owns the repro gate and the always-on basics (one bug per report, clean-state numbered steps, build/env/account, factual not blameful). This branch is the craft: what actually moves a report from the triage queue into a diff.

## Reduce, don't just describe

The empirical gap is the whole game: developers rank steps-to-reproduce, a stack trace, and a failing test case as the most valuable elements — and these appear in barely ~12% of real-world reports. The leverage isn't writing more, it's supplying the rare thing.

- **Minimise until every step is load-bearing.** Delete each step and data item that isn't required to still trigger the failure. A reduced repro does double duty: it points at the fault (everything left is essential) and it deduplicates — two messy reports often collapse to the same bug after reduction. State the boundary: the smallest change that makes it appear, and the one that makes it vanish.
- **The stack trace is the highest-leverage artifact.** ~98% of fixes touch the exact exception in the trace. Paste the full trace (not a screenshot of it), the response body, and the console + network log — text the developer can grep, not pixels.

## Intermittent is reportable — quantify it

A flaky bug filed as "happens sometimes" gets closed; the same bug with data gets investigated. Report reproducibility as a fraction — **"fails 7/10"** — plus the exact first-occurrence timestamp so the developer can line it up against their server logs. Note what you varied between passes (timing, order, data, concurrency); the variable that correlates with failure is usually the actual cause. Distinguish a real intermittent product bug from a flaky *test* — the latter is noise that buries real defects, not a bug report.

## Hand over the regression range

If it worked before, that's the most fixable kind of bug. Name the last-known-good build and the first-bad build; a `git bisect`-able range turns "go investigate" into "review this diff." A defect that matches a previously-closed one is a **regression** — say so, link the original, and note whether it's an incomplete fix or a reintroduction.

## Severity and priority are two numbers, and the scale only works if it's scarce

- **Severity** = technical blast radius (data loss / corruption / security exposure / crash → cosmetic); QA owns this and it's intrinsic to the defect. **Priority** = business urgency to fix now; product/stakeholders own this. They're orthogonal: critical-severity bug in a dead feature can be low priority; a one-pixel flaw on the buy button can be top priority.
- **Inflation kills the signal.** If more than ~10–15% of bugs carry the top grade, the scale is broken and developers stop trusting it. Reserve "critical/blocker" for the real definition. When a stakeholder needs a true emergency fixed, that belongs in a fast-lane channel (on-call / escalation), not in inflating the tracker — keep severity honest.

## Won't do

Pad the prose instead of supplying the trace/test · screenshot a stack trace instead of pasting it · drop an intermittent bug because it isn't 100% · omit the last-good build on a regression · merge severity and priority · grade everything critical.

Go deeper: Zimmermann et al., *"What Makes a Good Bug Report?"* (and the Springer follow-up *The significance of bug report elements*, Empir. Softw. Eng. 2020) for the valued-vs-supplied gap; David MacIver's *Notes on Test-Case Reduction* (drmaciver.com) for why reduction also normalises and localises.
