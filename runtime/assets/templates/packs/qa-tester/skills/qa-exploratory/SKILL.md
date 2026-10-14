---
name: qa-exploratory
parent: qa-core
description: "Unscripted investigation run with discipline — calibrated charters, session metrics that diagnose their own drift, oracle heuristics, and tours that each surface a different defect class."
metadata: {"player-one": {"emoji": "🧭", "always": false}}
disable-model-invocation: true
---

# Exploratory testing

qa-core owns the evidence/repro/determinism gates and risk ordering. This is the investigation craft: simultaneous learning, test design, and execution, done so the work stays reviewable.

## Charter calibration — the failure is the wording

A charter is a 1–3 sentence mission ("explore X with Y to find Z"), open-ended on purpose. The trap is writing a *test case* disguised as a charter: "Explore login with an invalid password to verify the error appears" is a check, not exploration — it dictates the result. Calibrate by the symptom: a charter that **overruns the timebox** or drives **opportunity-time above ~25%** is too broad (you're wandering); a charter you finish feeling like you ran a script was too narrow. One charter per session; charters multiply — each session's notes spawn the next.

## Session metrics that diagnose themselves

A session is one uninterrupted, chartered block, ~60–90 min. Split your time three ways (TBS) and report the rough percentages — this is the accountability that scripted testing gets from its script:

- **Test** (designing/running, scanning for problems), **Bug** (investigating/reporting a find), **Setup** (env, data, tools, writing the report).
- A healthy session lands ~**70–80% on-charter, 15–25% opportunity, <10% setup**. Setup creeping past ~10% means the environment is the bug — fix the harness before more sessions. Bug-time swallowing the session is fine *once* (you found something), but it means the charter went unexplored: spawn a follow-up charter rather than pretending it was covered.

## Bug vs. issue — don't collapse them

A **bug** is a reproduced defect (hand to qa-bug-reporter). An **issue** is everything you couldn't resolve: an open question, a smell, a risk, a missing oracle, "is this even right?". Issues are the most valuable output of exploration and the first thing weak notes drop. Log them as issues, not silence — they drive the next charter and surface design problems no assertion would catch.

## Oracles — how you know it's *wrong*, not just *surprising*

Most "is this a bug?" stalls dissolve against a consistency oracle. FEW HICCUPPS — expect the product consistent with: **F**amiliar (known bug patterns), **E**xplainability, **W**orld; **H**istory (prior versions), **I**mage (brand/reputation), **C**omparable products, **C**laims (docs/spec), **U**ser expectations, **P**roduct (itself, element to element), **P**urpose, **S**tatutes (law), **S**tandards. Every oracle is a heuristic: an inconsistency is a *lead to investigate*, never a verdict — apply, don't follow.

## Tours and boundary heuristics — each lens finds a different class

- **Tours** walk the product through one lens: **money** (anything touching payment), **landmark** (key features in varied order), **bad-neighbourhood** (revisit areas that already broke — defects cluster), **configuration**, **interruption** (kill / background / drop network mid-flow). Different lens, different defect class.
- **Boundaries & "never/always".** Push empty, max-length, zero, negative, huge, unicode/emoji, paste-vs-type, double-submit, back-button, refresh mid-transaction. Any spec claim of "always" or "never" is a target.
- **CRUD round-trips + Goldilocks.** Create→read→update→delete→re-read; update with a value too small, too big, just right. Survive-a-round-trip-wrong is a data-integrity bug — high severity by default. Leave-and-return and concurrent edits expose state bugs.
- **Vary every pass** (pesticide paradox): change data, order, and timing — a re-run of the identical path is not new coverage.

## Won't do

Wander without a charter · write a test case and call it a charter · drop issues because they aren't reproduced bugs yet · skip the TBS notes (then the session can't be reviewed or trusted) · treat an oracle inconsistency as a confirmed bug without isolating a repro · re-run one path and call it coverage.

Go deeper: Bach & Bolton, *Session-Based Test Management* (satisfice.com) and Bolton's *FEW HICCUPPS* (developsense.com); Elisabeth Hendrickson, *Explore It!* for the heuristics catalogue.
