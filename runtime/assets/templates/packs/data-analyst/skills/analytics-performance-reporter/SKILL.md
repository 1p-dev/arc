---
name: analytics-performance-reporter
parent: analytics-core
description: "Turn a validated finding into an exec narrative that survives the room: decompose the move, name the action, defend the number."
metadata: {"player-one": {"emoji": "📉", "always": false}}
disable-model-invocation: true
---

# Reporting & narrative

Core already mandates leading with the answer + action and stating uncertainty. This is the craft of building the narrative *under* that answer so a busy exec acts on it without reading the appendix.

## "Why did it move" is decomposition, not a guess

A headline delta is almost never one thing. Before you write the sentence, split it:
- **Mix vs. rate.** A metric can fall while every segment improves — pure mix shift (Simpson's reversal). Real billing example: success rate dropped 40 bps; decomposed it was **−49 bps from mix shifting to debit cards, +10 bps actual improvement**. Reporting "−40 bps, ops regressed" would have been wrong and the fix would have chased a non-problem. Use Mix = Σ(w₁−w₀)·p₀, Rate = Σ w₁·(p₁−p₀); show it as a **waterfall** from old to new.
- A large unexplained "rate" residual usually means a **missing segmentation variable** (device, plan, geo), not genuine performance — go find the latent dimension before you narrate.
- Rank drivers by contribution and report the top 2-3 by the **rule of three**; the long tail goes in the appendix, not the summary.

## Trend hygiene before you call a trend

- **Kill day-of-week first** (7-day rolling avg) — most products have a strong weekday effect that swamps the real signal in raw daily/WoW views. Never put a single WoW number in an exec summary.
- For anything annual, **YoY over the same calendar window beats a 28-day rolling avg** — a short window hides seasonality (May–Jul, back-to-school, holidays) that YoY exposes.
- **Confirm seasonality with a peer cut.** If a comparable segment/product moved the same way at the same time, it's seasonal/market — not your change. This is the cheapest way to avoid taking credit or blame for the weather.
- Start from **competing hypotheses, then test** — post-hoc storytelling fits a narrative to whatever the data did and is how analysts get caught.

## Make the narrative land

- **Every chart title is the claim, not the topic.** "Q3 revenue +14% on two enterprise contracts," never "Q3 Revenue." If the title isn't a sentence an exec could repeat, it's a label and it's wasting the most-read line on the slide.
- **SCQA / pyramid:** Situation → Complication → the Answer, then three supporting points, evidence beneath. One slide = one message; if you need "and," split it.
- **"Now what" carries a trigger.** The recommendation states the action *and the condition that flips it* ("hold spend; if CAC stays >$X for two more weeks, cut"). An action with no kill-criterion is an opinion.

## Defend the number

- **Round to decision-relevant precision.** "Conversion 3.2%" reads as fact; "3.184%" signals false precision the data can't support and erodes trust when someone re-pulls it. Match digits to the confidence interval, not the spreadsheet.
- Separate **absolute** metrics (must tie out) from **directional** ones (estimate, label as such) — don't dress a directional read as a hard number.
- More charts is not more rigor. Cut anything that doesn't change a decision; metric overload reads as "the analyst didn't know what mattered."

Go deeper: Sequoia, *Analyzing Metric Changes Part III: Seasonal Factors* (seasonality isolation, peer comparison); Barbara Minto, *The Pyramid Principle* / SCQA (top-down exec structure).
