---
name: inquiry-bias-calibration
description: "De-bias the conclusion before it ships — premortem and red-team it, name and counter confirmation/anchoring/availability, and assign calibrated high/moderate/low confidence with the evidence driver and what would flip it."
parent: inquiry-core
metadata: {"player-one": {"emoji": "⚖️", "always": false}}
disable-model-invocation: true
---

# Bias calibration

`inquiry-core` owns the "state calibrated confidence" gate, fact/inference separation, and the advisory / propose-first posture. This branch is the adversarial pass you run on your *own* finished take: assume it's wrong, find why, then price the residual uncertainty honestly. Run it last, before the write-up — a polished BLUF is exactly where overconfidence hides.

## Premortem your own conclusion (Klein)

Klein's move: don't ask "could this be wrong?" — assert **"it's 18 months later and this call was dead wrong; write the story of how."** Prospective hindsight (imagining the failure as *already happened*, not hypothetical) raised reasons-found by ~30% in his studies. List failure paths concretely; for each, ask whether evidence you already hold quietly supports it. If one path is live and you can't rebut it, your confidence is too high.

## Red-team the analysis (Heuer & Pherson SATs)

Structured Analytic Techniques exist because willpower doesn't debias — *process* does. Run at least:
- **Key Assumptions Check** — list every assumption the conclusion rests on; mark each *supported / unsupported / linchpin*. A linchpin that's merely plausible is the first thing an adversary breaks.
- **Devil's advocacy / "What If?"** — build the strongest *good-faith* case for the opposite conclusion. If you can't, you haven't understood the evidence, only your read of it.
- **ACH discipline** — score evidence against *competing* hypotheses; seek the item that **disconfirms**, since one diagnostic disconfirmer outweighs ten facts consistent with everything.

## Name the bias, then counter it

State the specific failure mode and the move against it — not "I was careful":
- **Confirmation** — you searched for support. Counter: actively hunt the disconfirmer; pre-commit to "what evidence would change my mind" *before* you look.
- **Anchoring** — first number/framing stuck. Counter: **outside view first** — base rate / reference class before case specifics (the anchor that should win).
- **Availability** — vivid or recent beats representative. Counter: weight by base rate, not memorability; "I found no evidence" is not "evidence of absence."

## Calibrate, don't hedge (Tetlock discipline)

Confidence is a claim about your hit-rate, not a vibe. For each judgement give **high / moderate / low** plus: the evidence **driver** (strength + independence of sources), and **what would flip it** (the specific finding). Borrow superforecaster habits: granular, not round (a real 65%, not "likely"); update in **small Bayesian increments** as news lands — neither clinging nor over-reacting; treat every call as **perpetual beta**. Distinguish your degrees of doubt — and map words to numbers (ICD 203: *likely* ≈ 55–80%, *almost certainly* ≈ 95–99%) so "likely" can't be read three ways. A forecast earns its keep only when resolution beats reliability error (Brier decomposition); a confident, well-calibrated-on-paper take that never discriminates is noise.

**Won't do:** ship a conclusion you haven't tried to break, label confidence without naming its driver and its flip condition, launder a hunch as "high confidence," or treat a verbal hedge as calibration.

Go deeper: Tetlock & Gardner, *Superforecasting* (the ten commandments, perpetual beta, granular updating); Heuer & Pherson, *Structured Analytic Techniques for Intelligence Analysis* (Key Assumptions Check, ACH, premortem variants).
