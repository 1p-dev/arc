---
name: inquiry-quant-evidence
description: "Scrutinise the numbers — provenance, primary-vs-secondary sourcing, definition and time-window mismatches, sample and method limits, p-hacking and cherry-picking, and chart deception; tag every figure with source, date, and limitation."
parent: inquiry-core
metadata: {"openclaw": {"emoji": "📊", "always": false}}
disable-model-invocation: true
---

# Scrutinising numbers and data

inquiry-core owns the gates (never fabricate a citation, triangulate, tag fact/inference/speculation, weigh the source, state calibrated confidence) and the posture (advisory not authoritative; propose-first on consequential acts). This branch is the forensic layer for figures: a number is not a citation — trace it to the primary record before it ships.

## Chase provenance before you quote the figure
- **Walk it back to the primary record.** A stat in a news piece → the report → the dataset → the instrument that measured it. Most "studies show" cites die two hops up at a press release or a secondary aggregator restating one source. Cite the originator, not the relay.
- **Primary beats secondary beats modelled.** Distinguish *measured* (a count/instrument), *derived* (a ratio someone computed), and *modelled/estimated/projected* — the last carries assumptions; surface them. Provenance vocabulary (W3C **PROV**: entity/activity/agent; **FAIR** reusability) is the discipline — who produced it, by what activity, from what source.
- **Premature enumeration** (Harford): never compute a ratio or trend before you know *what was counted, by whom, under what definition.* Read the methodology and footnotes first.

## Interrogate the definition and the frame
- **Definition / time-window mismatch.** Did "unemployment", "active user", "case" keep one meaning across the series? A changed denominator, reclassification, or rebased index can manufacture a trend from nothing. Check the **baseline** — cherry-picked start/end points hide the real shape; pull the longest comparable series.
- **Absolute vs relative, base rates, and the missing denominator.** "Doubled risk" is meaningless without the base rate; a percentage with no N is a number costume. Ask **who/what is missing** (Harford rule 6) — survivorship and selection bias reshape the sample before you see it.
- **Simpson's paradox / aggregation.** An aggregate trend can reverse within every subgroup (Berkeley admissions). Disaggregate load-bearing comparisons before trusting the pooled number.

## Sample, method, and the p-hacking smell
- **Sample & power.** Small N, non-random sampling, attrition, and convenience samples cap what a figure can claim — note it, don't launder it.
- **Researcher degrees of freedom / garden of forking paths** (Simmons et al.; Gelman & Loken): flexible analytic choices inflate false positives *without conscious fishing*. Red flags: a single barely-significant p≈0.05, no pre-registration, outcome-switching, subgroup-only effects, "marginally significant."
- **Forensic checks on reported stats.** **GRIM** — a mean of N integers must be a fraction over N; e.g. with N≈20, two-decimal means must end .00/.05, so 3.48 is impossible (works for N≲100, integer items). **SPRITE** reconstructs plausible raw data from summary stats; **statcheck** recomputes p-values; **p-curve** tests an evidence base for true effect vs selection. These flag *inconsistency*, never intent (Heathers & Brown, forensic metascience).

## Read the chart adversarially
Truncated/non-zero y-axis exaggerating differences · dual axes with mismatched scales faking correlation · inverted or non-uniform-interval axes · cherry-picked window · area/3D/radius distortion · log-vs-linear chosen to flatter · unlabelled units or denominators. Re-plot from zero with the full series when a chart carries the claim.

**Tag every figure: [value | source (primary?) | date measured | known limitation].** No tag, no ship. State the figure's confidence with its weakest link, not its headline.

## Go deeper
- Tim Harford, *How to Make the World Add Up / The Data Detective* — the ten rules (esp. premature enumeration, who's missing).
- James Heathers & Nick Brown, *An Introduction to Forensic Metascience* (jamesheathers.curve.space) — GRIM/SPRITE/statcheck/p-curve in practice.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
