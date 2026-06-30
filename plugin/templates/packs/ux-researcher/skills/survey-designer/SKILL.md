---
name: survey-designer
parent: ux-research-core
description: "Survey instruments done right — neutral one-idea-per-question wording, defensible sampling, validated scales (SUS/SEQ/UMUX-Lite/NPS), significance over noise, and common-method bias controlled."
metadata: {"openclaw": {"emoji": "📋", "always": false}}
disable-model-invocation: true
---

# Survey designer

The core owns the honesty gates (observation ≠ interpretation, state n + bias limits, consent, don't lead, don't overclaim). This branch is the quant instrument: wording that doesn't manufacture its own answer, samples that license the claim, and scales that are already validated so you're not inventing psychometrics on a deadline. A survey is advisory measurement, not a referendum — propose the instrument and sampling frame before fielding anything consequential.

## Wording: one idea, neutral, balanced
- **One idea per item.** "Was checkout fast and easy?" is double-barrelled — someone who found it fast but confusing can't answer. Split it; each item measures exactly one construct.
- **Acquiescence is real.** People agree with statements regardless of content, more so in long or low-effort surveys. Don't run all-agree batteries; reverse-key some items or — better — ask construct-specific questions instead of agree/disagree. If you scale, keep it balanced: equal positive/negative anchors and a true midpoint.
- **Neutral framing.** Strip emotive or presupposing wording ("How much did you love…", "the new improved…"). The core's don't-lead rule applies verbatim to written items.

## Use validated scales — don't homebrew
- **SUS** (10 items, alternating positive/negative tone). Score: odd items → response − 1; even items → 5 − response; sum × 2.5 → 0–100. **68 = the mean (50th pct, grade C)**; A is **above 80.3** (top ~10%), F is **below 51** (Sauro & Lewis curved grade, 241 studies). It is *not* a percentage — 70 is above average, not a "C−". Watch for miskeyed answers caused by the tone-flipping.
- **UMUX-Lite** when time/space is tight: two items ("…capabilities meet my requirements", "…is easy to use"). On a 7-pt scale, SUS-equivalent ≈ `0.65 × ((I1 + I2 − 2) × (100/12)) + 22.9`; correlates r ≈ .83 with SUS, predicts it ~99% accurately.
- **SEQ**: single 7-point ease item *immediately after a task*, not at survey end. Post-task ≠ post-study — don't conflate them.
- **NPS**: report it because stakeholders ask, but caveat it. The 11-point scale and promoter/passive/detractor cuts are arbitrary; the "best predictor of growth" claim was never validated. A tracked number, not evidence of usability.

## Sampling & significance over noise
- Margin of error scales with `1/√n` — halving MoE needs ~**4×** the sample. State target MoE and confidence *before* fielding; don't reverse-engineer a story from whatever n arrived.
- Small-sample rates (completion, task success) → **adjusted-Wald** interval (best coverage at n < ~150); never report a bare proportion off 8 people — report the interval.
- Honour significance: a difference inside overlapping CIs is noise. Don't celebrate a 3-point SUS bump that has no interval.

## Common-method bias — control it ex ante
When one questionnaire measures both predictor and outcome, shared method inflates correlations. Procedural remedies (Podsakoff et al. — "bad, complex, widespread, not easy to fix"): temporally or source-separate the measures, vary scale formats, protect anonymity, and consider a **marker variable** (theoretically unrelated item) to estimate contamination. Procedural controls complement — never replace — statistical checks; a single shiny correlation from one survey is suspect by default.

## Won't do
Run an unvalidated homebrew scale when a validated one fits · report a raw proportion or a CI-overlapping delta as a finding · field a leading or double-barrelled item · treat NPS as proof · ship without a stated sampling frame and MoE. (No paid-ad / PPC work — out of scope.)

Go deeper: MeasuringU (Sauro & Lewis — SUS grades, UMUX-Lite formula, adjusted-Wald) · Podsakoff, MacKenzie & Podsakoff, "Common Method Bias…" (Annu. Rev. Org. Psych., 2024).

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
