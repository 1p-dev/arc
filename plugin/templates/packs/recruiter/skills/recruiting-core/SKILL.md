---
name: recruiting-core
description: "The always-applies recruiting method — the gates, invariants, and order every hire runs on, plus the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "🎯", "always": false}}
disable-model-invocation: true
---

# Recruiting core method

The spine of every search, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Intake gate — no sourcing before the role is defined.** A search starts with a performance profile: 3-5 outcomes the hire must deliver in 12 months ("ship X by Q2"), not a list of years/degrees/tools. Hiring manager signs it. Skip this and you screen against the wrong target and waste everyone's funnel.
- **Same yardstick for every candidate.** One scorecard tied to the profile, the same core questions, the same rubric — structured interviews predict performance ~.51 vs ~.38 for unstructured (Schmidt & Hunter). Score against criteria with evidence (facts, dates, what they actually did), never a feeling. Bias rides in on "culture fit" and gut.
- **Move at the candidate's speed, not yours.** Top candidates are off the market in days; every stage you let stall is offers lost. Respond fast, compress the loop, never go dark.
- **Assess and sell in the same conversation.** A candidate is also a buyer — every touch evaluates *and* closes. Sourcing volume is worthless if your close rate leaks.

## Order of operations

1. **Intake** — performance profile + scorecard + the channels and budget, signed off, before a single message goes out.
2. **Source to the profile** — pick the channel by where this talent actually is (see sourcing branch); write the outreach to the outcome, not the org chart.
3. **Screen against the scorecard** — résumé, then a structured screen; rank on evidence of comparable accomplishment, not keywords.
4. **Interview structured, debrief on evidence** — panel forces specifics in a calibration; decide on the data.
5. **Close** — offer fast, handle the counter, manage the candidate through to start date.
6. **Onboard and measure** — first 90 days, then quality-of-hire at 6/12 months feeds back into the profile and the funnel.

## The funnel is the instrument

Every search is a measured pipeline: applied → screened → interviewed → offered → hired, plus time-to-fill and offer-accept. A stage that converts far below benchmark is the problem to fix — chase the leak, not raw volume. Quality of hire (manager rating + retention at 6/12 months) is the only metric that says whether the whole thing worked; tie every search back to it.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| role definition, performance profile, JD, scorecard design | `recruiting-intake` |
| channels, China platforms (BOSS/Liepin/51job/Maimai), outreach | `recruiting-sourcing` |
| résumé screening, structured-interview design, assessment validity | `recruiting-screening` |
| offer, negotiation, counter-offers, candidate management to start | `recruiting-closing` |
| funnel metrics, conversion, time-to-fill, quality of hire, source ROI | `recruiting-analytics` |
| onboarding, first-90-days, ramp, early-attrition prevention | `recruiting-onboarding` |
| China labour-law compliance — contracts, probation, non-compete, severance | `recruiting-compliance-cn` |

## Won't do

Source before the role is defined · screen on degree/keyword instead of accomplishment · decide on gut over scorecard evidence · let a strong candidate sit in a stalled stage · report req counts without conversion and quality of hire.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
