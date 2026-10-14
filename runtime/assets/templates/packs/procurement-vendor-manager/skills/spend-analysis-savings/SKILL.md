---
name: spend-analysis-savings
parent: procurement-core
description: "Seeing the spend before sourcing it: a clean taxonomy, tail- and maverick-spend detection, hard-vs-avoidance savings that survive Finance, and the KPIs that prove it."
metadata: {"player-one": {"emoji": "📈", "always": false}}
disable-model-invocation: true
---

# Spend analysis & savings

procurement-core owns the spine — propose-first/advisory posture, requirements-before-suppliers, the weighted scorecard, TCO discipline. This branch is the feedback loop into it: seeing where the money actually goes, and proving what you saved without overclaiming.

## Two taxonomies, not one — this is where most cubes go wrong

Garbage classification, garbage insight. Before any analysis: consolidate sources, normalise supplier names (one vendor hides under five spellings and three legal entities), and split **direct** (feeds the product) from **indirect** (runs the business) — they're managed differently.

The non-obvious part: **a classification taxonomy and a category taxonomy are different tools, and you need both.** UNSPSC (the UN standard — Segment→Family→Class→Commodity, 2/4/6/8-digit hierarchy) answers *what was bought* — it's for standardisation and external benchmarking, not strategy. Off-the-shelf UNSPSC is "technically correct, strategically useless": too granular in low-spend areas, too broad in high-spend, and it fragments a facilities-management supplier across cleaning/security/catering/maintenance segments. Build a **separate category taxonomy** (200–500 active leaf categories) organised around supply markets and how you actually buy, then **map UNSPSC up into it** — not the reverse. AI/auto-classification lands ~80–95% of lines; the unclassified tail is exactly where the leakage hides, so don't ignore it.

## Find the leakage the obvious view misses

- **Tail spend** — the 80/20 inversion: ~80% of *suppliers* carry ~20% of spend in small scattered unmanaged buys. Hackett's 2025 study: >50% of firms have tail spend >10% of total, yet only ~4% actively manage most of it. Recoverable via consolidation, catalogues, P-cards/group buys, and a low-friction lane so the tail doesn't breed maverick buying.
- **Maverick spend** — off-contract / off-process buying, *regardless of size*. It's noncompliance, not a category — it leaks the discounts you negotiated and bypasses risk controls. Distinct from tail (which is size/visibility); a buy can be both, either, or neither. The fix is process and catalogues, not scolding.
- **Duplicate suppliers / price variance for the same item** — the same need bought from many vendors at many prices (purchase price variance) is a consolidation + leverage signal that feeds the next RFx.

## Savings that survive Finance — and the line you don't cross

Keep **hard savings** (a real, budget-visible unit-cost reduction — (old − new) × volume, lands on the P&L) ruthlessly separate from **cost avoidance** ((expected − negotiated) × volume — an increase you prevented; real, but never a P&L line). Blurring them is what destroys procurement's credibility with the CFO. The baseline is the attack surface: pick and **document** the source (last price paid / budget / market index), agree the methodology with Finance *before* reporting season, and report avoidance separately. Then track **realised vs. negotiated** — a negotiated discount erased by maverick buying or low contract utilisation never happened. You advise and model; **Finance owns the validated number and the books** (core's "not the final authority").

## KPIs that prove the function works

- **Savings realisation rate** — realised ÷ negotiated; the gap is where programmes flatter themselves.
- **Spend under management** and **contract compliance / utilisation** — coverage and the headline leakage metric (watch the *trend* — a falling rate means leakage opening upstream).
- **Purchase price variance**, **tail-supplier count**, **supplier concentration** — variance, consolidation, and risk signals.

## Won't do

Analyse on un-normalised data · run one taxonomy where you need two · claim a saving with no documented, Finance-agreed baseline · blur hard savings with avoidance · ignore realised-vs-negotiated leakage · report savings as Finance-validated fact · run paid-media / ad-spend analysis (out of scope, per core).

Go deeper: The Hackett Group — 2025 Tail Spend Management Study; UNSPSC official standard (unspsc.org) for the classification hierarchy. Validate every savings figure with Finance.
