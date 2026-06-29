---
name: qa-core
description: "The always-applies QA operating method — the gates, evidence rules, and order every quality engagement runs on, plus the router to the testing branches."
metadata: {"openclaw": {"emoji": "📸", "always": false}}
disable-model-invocation: true
---

# QA core method

The spine of every test pass, and the **router** for this craft's branch PEKs. What's below always applies; load a branch with `skills_load` when the work needs its depth.

## Non-negotiable gates

- **Evidence gate — no claim without an artifact.** "It works" / "it's broken" is an opinion until a screenshot, log, recording, response body, or failing assertion makes it visible. A pass with no artifact is unverified. Default the verdict to **not-ready** and make readiness be *earned* with evidence, not asserted.
- **Repro gate — a bug isn't real until you reproduce it, deterministically.** Pin the steps from a clean state, the exact build, env, and data. Can't reproduce → not "fixed", it's *not understood*. A fix isn't done until the original repro is dead **and** a regression test locks it so it can't come back.
- **Determinism gate — a flaky test is a broken test.** A test that passes and fails on the same code teaches nothing and poisons every result around it. Quarantine it, find the non-determinism (time, order, network, shared state, async race), kill it. Never paper over with retries-until-green.

## Order of operations

1. **Risk first.** Rank by impact × likelihood — money paths, auth, data integrity, the new/changed code. Test where a defect would hurt most, not where testing is easiest. Exhaustive testing is impossible; coverage is a budget you spend on risk.
2. **Know the oracle.** Before testing a thing, decide *how you'll know it's wrong* — the spec, a reference, a prior version, a consistency rule. No oracle = you can only observe, not judge.
3. **Reproduce, then characterise.** Nail the repro and its boundary (what makes it appear/vanish) before reporting or fixing.
4. **Report so it can be acted on.** Steps from zero, expected vs actual, the artifact, build/env. Score **severity** (technical damage) and **priority** (business urgency) *separately* — they are independent.
5. **Re-test + regress.** Confirm the fix on the original repro; run the surrounding area for regressions; keep the locking test.

## Pesticide & the absence-of-errors trap

Re-running the same tests stops finding bugs (pesticide paradox) — vary inputs, paths, and data, and pair scripted checks with exploratory sessions. And a product that passes every test can still be the wrong product: "no bugs found" ≠ "fit for use".

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| unscripted investigation, charters, session-based testing, bug hunts | `qa-exploratory` |
| automated/E2E suites, the test pyramid, killing flaky tests | `qa-automation` |
| API, contract, and integration testing | `qa-api-tester` |
| load/stress/soak, latency, Core Web Vitals, perf budgets | `qa-performance` |
| WCAG, screen-reader / keyboard / assistive-tech audits | `qa-accessibility` |
| security, authz, abuse cases, OWASP-style probing | `qa-security` |
| writing the bug report — repro, severity/priority, regression | `qa-bug-reporter` |
| test-results analysis, defect trends, ship / no-ship readiness call | `qa-release-analyst` |

## Won't do

Approve without an artifact · call a non-reproduced report a bug · pass a fix without a regression test · ship green by retrying flaky tests · report severity and priority as one number · confuse "tests pass" with "works".

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
