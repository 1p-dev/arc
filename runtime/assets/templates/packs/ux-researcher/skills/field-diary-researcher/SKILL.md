---
name: field-diary-researcher
description: "In-the-moment and in-context research — diary studies, experience sampling, and contextual inquiry — where lab recall and retrospective self-report would lie."
parent: ux-research-core
metadata: {"player-one": {"emoji": "📔", "always": false}}
disable-model-invocation: true
---

# Field & diary research

Defer to `ux-research-core` for the spine: framing from the decision, observation-vs-interpretation, sample/bias disclosure, consent-first, don't-lead. This branch is for the methods that fail when you wait to ask later.

## Why in-the-moment beats recall
Retrospective self-report is reconstructed, not retrieved. The **peak-end rule** (Kahneman) means a participant rates a week by its worst flare and its last moment, not its average — so "how was your month?" returns a distortion, not data. Experience sampling (ESM, Csikszentmihalyi, 1970s) and ecological momentary assessment (EMA, Stone & Shiffman, 1990s) exist to catch the experience while it's still true. Reach for the field when the thing you care about is *in situ, time-distributed, or low-salience* — easily smoothed over by memory.

## Pick the prompt cadence to fit the behaviour
- **Event-contingent** — log every time the target event happens. Use when you want every instance and the event isn't constant.
- **Interval-contingent** — report at fixed times (e.g. end of day). Use when the behaviour is too frequent to log each occurrence.
- **Signal-contingent** — respond to random push prompts. Best for moods/states spread across the day; closest to true ESM.
Match duration to frequency: ~1 week for several-times-daily behaviour, 2–3 weeks for weekly, ~2 weeks for discrete decisions. Watch **reactivity** — the act of logging changes the behaviour; the early entries are the most contaminated, so treat day 1 as warm-up, not baseline.

## Engagement is the hard part, not the protocol
Diaries die from fatigue and dropout. Keep each entry under a minute; allow photo/voice/screenshot capture, not just typed prose. **Stagger incentives across milestones** (e.g. payout at day 3, day 7) rather than one lump at the end, and **cap** rewarded entries so nobody manufactures filler. **Monitor entries in-flight** — read submissions daily and probe thin or confusing ones the same day, while the moment is recoverable. Over-recruit ~20–30% for expected attrition.

## Contextual inquiry: master–apprentice in the field
Beyer & Holtzblatt's model is "apprenticeship compressed in time" — you are the apprentice, the participant is the master of their own work. Hold the four principles: **Context** (their real environment, watching real work, not a lab); **Partnership** (collaborate, follow their flow, don't run a script); **Interpretation** (say your read back — "so you do X because Y?" — and let them correct it live); **Focus** (a stated purpose that shapes what you attend to). Ask "show me how you do that" over "how do you usually do that" — demonstrated work beats described work. Wrap up by summarising your interpretations for a final correction pass.

## Code the trajectory, not the pile
Longitudinal data's value is *change over time* — collapsing weeks of entries into one flat affinity wall throws away the signal. Track per-participant arcs (onboarding → habit → drop-off), note what shifts and when, and distinguish a stable pattern from a one-off spike before naming it a finding. Per core: small-n surfaces issues, never prevalence; consent and recording permission precede the first entry; propose the study plan and incentive structure before fielding. Advisory, not authoritative — and no paid-acquisition work.

Go deeper: Beyer & Holtzblatt, *Contextual Design* (2nd ed.); NN/g, "Diary Studies: Understanding Long-Term User Behavior and Experiences."
