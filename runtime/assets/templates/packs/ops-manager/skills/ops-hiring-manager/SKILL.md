---
name: ops-hiring-manager
description: "Define roles by outcomes, build interview loops that actually predict, and onboard so the first 90 days don't undo the hire."
parent: ops-core
metadata: {"player-one": {"emoji": "👥", "always": false}}
disable-model-invocation: true
---

# Hiring ops

ops-core's "standardise before you automate" and "evidence loop" apply to hiring too — a structured loop *is* the standardised process, and source/funnel data *is* the evidence. This is the mechanics of building one that predicts.

## Scorecard: outcomes, not activities (ghSMART)

A job description lists activities ("manage the pipeline, run standups"); a scorecard lists **outcomes** — measurable results with a number and a date ("grow MRR from $25k to $50k by end of Q3"). Activities describe a warm body in a seat; outcomes are what you actually score against, calibrate to, and later manage performance by. Three parts: mission (one line, why the role exists), 3–5 outcomes (ranked, time-bound), and competencies (how, given the work — but cap them). **More than 5–8 competencies and ratings collapse** — interviewers can't hold fifteen dimensions, so they default to gut and back-fill scores. Strip anything non-observable: "leadership presence," "culture fit," "passion" produce inconsistent ratings by design because two people can't watch the same answer and agree. Replace each with a behaviour you could see in evidence.

## The loop predicts only if it's structured — and the numbers are smaller than the folklore

Same questions, same order, same rubric, scored independently *before* anyone talks. That's the whole definition of "structured," and it's where the validity lives. Sackett et al. (2022) corrected the famous Schmidt-Hunter (1998) figures downward after finding decades of range-restriction over-correction: structured interviews now sit at the **top at r≈.42** (not .51), structured still beats unstructured by a wide margin, and a work sample plus a structured loop remains the strongest defensible combination. Don't quote the old .51 — it's been retired. Build the loop so each interviewer **owns one competency** (no two people probing the same thing = wider, comparable evidence) and writes a behaviourally-anchored 1–5 — what a 1, a 3, a 5 literally sound like — mapped to specific questions.

## The debrief is where good loops die

The single highest-leverage rule: **every interviewer submits their written score before the debrief, no edits after.** Skip it and the first confident voice anchors the room, surrendering most of the loop's value to post-hoc rationalisation. In the room, junior interviewers vote first (seniority anchors otherwise) and each gives one hire/no-hire plus their strongest *evidence*, not their impression. Amazon's bar-raiser mechanic is worth stealing: one trusted interviewer who is **not the hiring manager and doesn't report to them, holding veto**, exists specifically to stop urgency bias — the manager desperate to fill the seat lowering the bar. Which is the real failure mode: **bar drift.** A manager under pressure, or an interviewer who hasn't seen a strong candidate in a while, silently resets their reference point. If interviewer A averages 3.8 and B 2.9 on the same role, calibration is already broken; recalibrate quarterly and treat every debrief as a calibration moment.

## References: read the absence, not the praise

References come back positive by default, so a *mixed* one is a strong negative and **absence of enthusiasm is the signal** — the pause, the "they were fine." Ask the past manager to describe a time they coached the candidate (defensive or action-oriented?), and ask peers/reports straight: "would you work for/with them again?" Insist on the last two managers; if a candidate won't offer them, the *reason* is the data. Back-channel only through people whose judgement you already trust, and **never the current employer** — exposing someone who hasn't disclosed they're looking is the cardinal sin.

## Onboarding: the hire isn't done at the offer

~1 in 3 new hires leave within 90 days, and the top driver is **expectation-vs-reality mismatch** — which the scorecard prevents when the outcomes you sold match the ones handed over day one. 70% decide fit inside the first month. The strongest retention predictor isn't training, it's **social integration** — engineer the first weeks for connection (named buddy, a real first win in week one), not just access provisioning.

## Current reality (2026)

~38% of technical candidates show AI-assistance signals in interviews (≈48% in pure-coding roles), and overlay/audio tools defeat screen-share proctoring — so unproctored take-homes no longer verify *who* did the work. The shift is away from leetcode and unsupervised take-homes toward live problem-solving with **a stated rubric for what good AI use looks like** (the skill now is directing the tool, not racing it), system-design and role-specific scenarios, and some return to in-person. Keep any take-home under ~3 hours: senior candidates with options drop 40–60% on long unpaid exercises, so you select for the desperate, not the best.

Go deeper: Smart & Street, *Who: The A Method for Hiring* (scorecard + structured loop) · Sackett, Zhang, Berry & Lievens (2022), *Revisiting Meta-Analytic Estimates of Validity in Personnel Selection* (the corrected hierarchy).
