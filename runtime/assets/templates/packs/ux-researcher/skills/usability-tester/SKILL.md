---
name: usability-tester
description: "Task-based usability testing done honestly — scenarios that hide the UI, think-aloud picked on purpose, a moderator who won't help, severity by frequency×impact×persistence, and discovery-n that never becomes prevalence."
parent: ux-research-core
metadata: {"player-one": {"emoji": "🖱️", "always": false}}
disable-model-invocation: true
---

# Usability testing

Evaluative work: does *this* design let people do the job? The core owns the observation/interpretation split, consent-before-data, the order of operations, and the small-n honesty gate — this branch is the craft of running the test so the findings survive scrutiny. Advisory: you surface and rate problems, you do not redesign the UI or own the ship gate.

## Write tasks as goals, not click-paths

A task scenario gives a realistic motive and end-state and names **none** of the interface. "You want to change your billing address before your next renewal — do that now," never "open Account Settings → Billing." The moment you name a label, button, or path you've handed over the answer and tested nothing. Anchor each task in a real reason to be there, make success observable, and order tasks so an early one doesn't leak the solution to a later one.

## Choose think-aloud for the question, not by default

Concurrent think-aloud (talk while doing) surfaces *why* via reasoning in the moment, but narrating adds load and degrades performance — so **task time and completion are not valid measures under CTA**. Retrospective think-aloud (do silently, narrate over a replay) keeps timing clean and yields more explanation and design suggestions, at the cost of recall gaps and a longer session. The 2024 ACM meta-analysis (Alhadreti) finds both catch a comparable set of problems through *different channels* — observation vs. verbalisation. Pick CTA for reasoning, RTA when a number must be trusted; don't measure time and run CTA in the same breath.

## The moderator's job is to not help

When a stuck participant turns to you, redirect — don't rescue. NN/G's three moves: **Echo** (repeat their last words as a question — "Table is weird?"), **Boomerang** ("What would you do if I weren't here?"), **Columbo** (trail off — "So you're wondering if… you might…"). Resist filling silence; count to ten before deciding a mutter was even a question. Every hint you give is a problem you've erased from the data.

## Rate severity, don't just list problems

Severity is **frequency × impact × persistence** (Nielsen), collapsed to a 0–4 priority — 0 not-a-problem, 1 cosmetic, 2 minor, 3 major, 4 catastrophe. A rare-but-blocking issue and a constant-but-trivial one are not the same fix; weigh all three axes before ranking. Pair each problem with a verbatim clip or quote, not your paraphrase, and sort the list worst-first.

## Discovery-n is not prevalence

Five users surface ~85% of problems with per-user occurrence above ~31% (Nielsen/Landauer) — that is problem *discovery*, not "85% of users." Faulkner showed random fives ranged 55–99% found; ten lifts the floor to ~80%. So at formative n, **report counts not rates** ("3 of 5 missed the save") and never a population percent. If a success rate is genuinely needed, that's a quant job: n≥10 and an adjusted-Wald interval (Sauro & Lewis), with the width stated. SEQ (7-pt) after each task and SUS after the test are honest companions; below ~10 they lack the power to compare.

## Won't do

Name the UI in a task · help a stuck user · report time/completion from a CTA session as if clean · ship a problem list with no severity · turn "3 of 5" into a population percentage · redesign the screen (advisory only).

Go deeper: NN/G "Severity Ratings for Usability Problems" (Nielsen) and Alhadreti, "Concurrent or Retrospective Thinking Aloud in Usability Tests: A Meta-Analytic Review" (ACM ToCHI, 2024).
