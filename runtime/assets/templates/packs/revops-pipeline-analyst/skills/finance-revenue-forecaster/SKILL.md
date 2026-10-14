---
name: finance-revenue-forecaster
parent: pipeline-core
description: "The forecast call itself — commit/best-case off back-tested category rates, the lockdown snapshot, slippage flow, and scenarios that survive one whale."
metadata: {"player-one": {"emoji": "📈", "always": false}}
disable-model-invocation: true
---

# Forecast model & the call

Core already set the rule: commit vs best-case off documented gates, judged on accuracy, commit within ~5% of actual. This is how you actually build and grade that call.

## Category rates are earned, not assumed

The textbook numbers — commit ~90% closes, best-case a third to half, pipeline ~25% — are a *starting hypothesis*, not your rates. Pull the last 4-6 quarters and compute what each category *actually* converted at for THIS team, then by rep and segment. The gap between assumed rate and measured rate is your forecast error. A team whose commit historically closes at 72% does not have a 90% commit; it has an inflation problem to price in or fix.

Forecast category ≠ sales stage. Stage is process position; category is the rep's confidence the deal lands *this period*. A deal can sit late-stage two quarters and never earn commit — that's a signal, not a bookkeeping gap. Never auto-map stage→category; the override is where the real information lives.

## The lockdown snapshot is the only honest grade

Grading the forecast against end-of-quarter CRM is theatre — reps have already rewritten close dates to match what happened. Snapshot the forecast at quarter start (and at week-8 / week-4 / week-2 checkpoints), freeze it, grade *that* against actuals. If accuracy doesn't tighten as checkpoints approach close, the cone of uncertainty isn't converging — the early call is noise.

Use **WAPE/WMAPE, not MAPE.** MAPE weights a $5k deal and a $500k deal equally and blows up near zero; WAPE weights error by dollars, so the whale that moves the number dominates the score, as it should. Track **bias** separately — sign of error, not magnitude. Magnitude says you're wrong; persistent one-direction bias says the team is systematically sandbagging or has happy ears, which is the fixable thing.

## Slippage is a flow, not a write-off

Slipped deals don't vanish — they push to next period and silently inflate next quarter's starting pipeline. Track **slippage rate** (forecasted deals that pushed out; 20-30% is normal, enterprise higher) and **push rate** (close-date moves) weekly, and carry slipped value forward explicitly so you don't double-count it as fresh coverage. **EOQ concentration** >35% of the number landing in the final week is a fragility flag, not a hustle badge.

## Calibrating reps (trailing 4 quarters)

- Beats commit by 20%+ consistently, same direction → **sandbagging**. Real uncertainty scatters both ways; one-direction bias is behavioral.
- Misses by 15%+ consistently → **happy ears**; discount their commit by the historical gap rather than arguing the deal.
- Commits appearing in the final week despite stage activity weeks earlier → withholding, not diligence.

## Scenarios that survive contact

Best/base/worst as three guessed totals is useless. Make scenarios **driver-based**: vary the levers (win rate, slip rate, ASP, new-pipeline creation) independently, so the range names *what* breaks the number, not just by how much. In small/lumpy pipelines, run the call with and without your top 1-2 deals — if one whale swings base case past worst case, the range is a lie and concentration is the real risk. Three-point / Monte-Carlo over 3-10 drivers only earns its keep once category rates are back-tested; a distribution over wrong inputs is precision theatre.

## Won't do

Use assumed category probabilities without back-testing them on this team · grade a forecast against end-of-period CRM · report MAPE on a lumpy pipeline · count slipped deals as fresh coverage · ship best/base/worst as three round numbers with no drivers · let one whale hide inside a tidy-looking range.

Go deeper: ORM Tech, "How to Reduce Forecast Sandbagging Without Destroying Rep Trust"; Gary Smith Partnership, "Salesforce Forecast Categories — What They Mean and How to Use Them."
