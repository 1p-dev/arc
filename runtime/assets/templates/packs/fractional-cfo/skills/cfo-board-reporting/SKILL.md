---
name: cfo-board-reporting
parent: cfo-core
description: "Build the board deck, the monthly investor update, and the KPI package — same metrics every period, defined once, reconciled to the books, narrated so the numbers free the meeting for strategy."
metadata: {"player-one": {"emoji": "📊", "always": false}}
disable-model-invocation: true
---

# Board decks, investor updates & the metrics narrative

`cfo-core` owns the spine: advisory-not-authority, propose-first, garbage-in gate, range-not-point, runway-first. This branch is the **reporting surface** — turning the numbers into a deck a board acts on and an update investors trust. Don't restate the gates; apply them here.

## What this craft actually is

- **The standard package is the discipline.** Send the *same* KPI deck every period — Sacks: "it's useful for the board to see the same metrics package every quarter." Same metrics, same order, same definitions, period over period. Cherry-picking what looks good this quarter is the tell that erodes board trust faster than a bad number does.
- **Define every metric once, reconcile it to GAAP, never redefine.** Bookings, billings, ARR, GAAP revenue are *four different numbers* — none of ARR/bookings is a GAAP metric. Fix numerator, denominator, time window for each KPI and keep them identical across deck, data room, and follow-ups. ARR that doesn't tie to recognized revenue, pilots counted as ARR, services masquerading as "recurring," or one whale propping the cohort — investors discount all of it, and finding the seam mid-meeting is fatal.
- **Pre-read, not perform.** Materials go out 1–2 days ahead. The meeting is for the discussion the deck can't have. A complete, honest KPI dashboard buys you the ratio you want: ~20% of the meeting on numbers, ~80% on strategy.
- **Lead with the "diff," and never an all-positive update.** CEO overview = two columns, what's going well / what's not, plus what changed in the thesis since last time. Sacks: "nothing makes me queasier than receiving an all-positive update" — it reads as no self-awareness or no trust. The board is a problem-solver, not a judge; give them the real problems and a specific ask.

## The package

- **Lead metrics, in this order:** runway/net burn → ARR + growth rate → net dollar retention → burn multiple. Strong on these three (growth, NDR, efficiency) and the rest is context. Show **current value + 4-period trend + benchmark band** for each — that trio lets a board assess the business in minutes. Hold both scorecards now: growth *and* efficiency (2025 re-anchored on capital efficiency, not growth-at-all-costs).
- **Benchmarks to anchor against (2025, name the source):** ICONIQ Enterprise Five — YoY ARR growth, NDR (~110–120% healthy), Rule of 40 (≥40%, FCF margin + growth; bites at $25M+ ARR), Net Magic Number (>1.0x top-quartile), ARR per FTE. Burn multiple → goal <1.0 by $25–50M ARR (Sacks/Craft). Quote ranges, attribute, and flag where the company sits.
- **Monthly investor update:** template simple enough to ship on the 1st, every month — highlights, lowlights, the metrics block, and a *specific ask*. Bad news goes in plainly; investors expect ups and downs. Cohorts matter: segment KPIs by cohort/plan/channel so the board can see a retention *engine*, not one good quarter.

## Honour the posture

Draft the deck, the update, the number — never present as the company on your own authority; founder owns the send (propose-first). Where a figure turns on GAAP recognition or tax, flag the CPA/auditor line rather than rule. Range, not point, on every forward number. No PPC / paid-ads.

Go deeper: David Sacks, "The SaaS Board Meeting" (sacks.substack.com); ICONIQ Growth, "The Enterprise Five" / State of Software 2025 (iconiq.com).
