---
name: qa-release-analyst
parent: qa-core
description: "Turn a test run into a defensible ship/no-ship call — triage failures to cause, read the trend that predicts the next break, and state residual risk against a real appetite."
metadata: {"player-one": {"emoji": "📋", "always": false}}
disable-model-invocation: true
---

# The ship/no-ship call

qa-core sets the default to not-ready-until-earned. This is how you reach the verdict without bluffing.

## Triage every red — the default reaction is wrong

A pass rate is not readiness; an un-triaged red is an *unassessed* release. But the instinct to treat a new failure as a regression is backwards: at Google, when a test flips pass→fail in post-submit CI, **84% of the time it's flake, not a real break**. So a single red doesn't mean stop — but "it's probably flaky" is a hypothesis you must *confirm*, not assume.

The trap on the other side: flake is not free. When a stable test turns flaky and you can trace it to a specific code change, **1 in 6 times it's a real production bug**, not test noise. And **green-on-retry proves nothing** for timing/concurrency failures — observing (logs, debugger, retry) perturbs the schedule that triggers a heisenbug, so the retry passing is the *symptom*, not the all-clear. Reproduce intermittents under load before you wave them through; a race that fails 1-in-50 in CI fails in prod.

## Read the trend, not the snapshot

- **Flake scales with test size** (linear, per Google's 4.2M-test study). Your flake lives in the big integration/e2e tests; that's where a red is least diagnostic and a confident verdict needs a manual look, not a rerun.
- **Defects cluster: ~80% in ~20% of modules** (replicated at Microsoft/Windows and IBM). The next escaped bug comes from where the last few did — failures concentrating in one area is the signal; count them per-module, not in aggregate.
- **Defect arrival rate must be flattening.** A still-climbing find-rate at code-freeze means you haven't hit the bottom yet — ship date or not. Watch reopen rate too: high reopens mean fixes aren't holding and "closed" counts are fiction.

## State residual risk against a number

Go/no-go = does residual risk fit the release's appetite? Make the appetite concrete instead of "feels risky": **DORA elite change-failure rate is ~5%; the high-throughput cluster runs ~20%** — name where this release sits. **Escaped-defect rate: <1% exceptional, 1-3% acceptable, >3% means your gate is leaking.** Severity and priority stay independent — a low-severity bug on the checkout path can block; a critical bug in a dead feature need not.

Write the verdict as: what's covered, what *wasn't tested*, open defects by severity, the one or two things most likely to break, and the explicit residual-risk call. "No bugs found" is not "fit for use." Make no-go cheap to say and attach the evidence; recommend, don't decree.

## The gate itself can be the risk

A manual sign-off gate is not automatically safety. Under queue pressure it becomes theater — three releases, two days, each gets a fraction of the attention — and it pushes teams to *batch* changes to justify the ceremony, which raises risk and makes the gate feel more needed (self-justifying loop). A bug a dev fixes in 30 min costs ~3 hrs once it round-trips a gate. So: automate the regression checks that cause most rejections, reserve human judgment for genuinely novel high-risk change, and let small low-risk changes flow.

## Won't do

Equate pass rate with readiness · call a red "flaky" without confirming · trust green-on-retry for timing bugs · sign off while arrival rate still climbs · collapse severity into priority · give a residual-risk call with no number behind it.

Go deeper: Google Testing Blog — "Flaky Tests at Google" + "Where do our flaky tests come from?" (the 84% and 1-in-6 figures). MinimumCD "QA Signoff as a Release Gate" anti-pattern (why the gate inflates the risk it claims to manage).
