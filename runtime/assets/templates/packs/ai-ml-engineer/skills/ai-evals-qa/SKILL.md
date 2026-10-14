---
name: ai-evals-qa
parent: ai-core
description: "The eval evidence base: error analysis, validated judges, calibration, regression gates that survive non-determinism, drift without labels, and fairness audits that aren't noise."
metadata: {"player-one":{"emoji":"🔬","always":false}}
disable-model-invocation: true
---

# Evals & model QA

ai-core mandates the gate and a 50–200 case golden set. This is how you make that evidence trustworthy instead of theater.

## Error analysis is the work — metrics come last

Teams that get evals right spend **60–80% of effort looking at data**, not building checks. The loop, borrowed from qualitative coding: **open code** (read a trace, write a free-text note on the *first* failure only — upstream errors cause the downstream ones), then **axial code** (cluster notes into named failure categories, count each). Review **≥100 traces to start; stop when ~20 new traces add no new category** (theoretical saturation). Your golden set and your metrics fall out of this taxonomy — they are not chosen up front. **Generic prefab metrics (a stock "helpfulness"/"hallucination" scorer) create false confidence**: you don't know what they actually fire on. Build expensive checks only for failure modes you'll iterate on repeatedly; everything else stays a cheap assertion/regex/reference check.
**Criteria drift is real and expected**: graders change their definition of "good" once they see outputs. Eval design is iterative human sensemaking, not a target you set once and hand to an optimizer. A suite passing 100% isn't reassuring — it's under-challenged; a meaningful suite often sits around **70%**.

## A judge you haven't validated is a random number generator

Before trusting any LLM-judge, measure it against a human-labeled set: **TPR and TNR on a held-out split**, not "accuracy" (which hides class imbalance). One **benevolent dictator** (a single domain expert) beats committee labels for small/medium teams — track Cohen's κ only when you genuinely have multiple annotators. **Prefer binary PASS/FAIL over Likert** — the 3-vs-4 boundary is noise; decompose into several binary sub-checks instead.
The judge's own biases are large and documented: frontier judges **exceed 50% error on adversarial bias tests**; position bias is real and non-random across 15 judges / 150k instances. Mitigations that move the needle: **swap response order and average** (or discard order-inconsistent verdicts), **reference-guided grading > prompt-only**, **judge from a different model family than the generator** (self-preference inflates win rates), and meta-judging over debate ensembles. **A >20–25% judge-vs-human divergence rate means recalibrate, not ship.**

## The judge is biased even after debiasing — correct the number

An imperfect judge with sensitivity q₁ and specificity q₀ makes your raw pass rate p̂ *systematically* wrong. Report the bias-adjusted (Rogan–Gladen) estimate: **θ̂ = (p̂ + q̂₀ − 1) / (q̂₀ + q̂₁ − 1)**, with q̂ from your calibration labels, and a CI that includes calibration uncertainty (not just test-set sampling). Counterintuitive but proven: **how you allocate calibration labels across correct/incorrect classes matters more than the total count** — skew toward whichever class the judge gets wrong more often. When the judge is decent (sensitivity & specificity both **>~0.79**) and true accuracy is near 0.5, this corrected estimator has *lower variance than direct human grading* of the same budget.

## Calibration: probabilities and the gate itself

Calibration means a predicted 0.8 is right ~80% of the time — distinct from discrimination (AUC). Check reliability curves / ECE, not just AUC; a model can rank perfectly and still be badly calibrated, which breaks any threshold or expected-value decision downstream. Calibration degrades fastest under distribution shift — re-check per subgroup and on out-of-time data, never just in-sample.

## Regression gates that survive non-determinism

**Temperature 0 is not deterministic** — batching changes kernels, and the variance is large enough to flip which output a judge prefers. So a single-run pass/fail gate is flaky by construction. **Average the metric over 3+ runs** (study the distribution over more if a result is load-bearing); gate on the distribution, not one sample. The strongest production signal isn't "score dropped" alone — alert on the **joint condition of input drift + a measurable eval-score drop**; drift with no quality impact is a false alarm that burns on-call.

## Drift without labels, fairness without noise

In LLM pipelines there is no fixed tabular feature space, so **classic PSI on raw input doesn't apply** — track embedding drift on inputs/retrieval, prompt-structure drift, tool-call distribution shift, and online quality scores (faithfulness, groundedness). When a PSI/CSI alert *does* fire on an engineered feature, **audit the upstream pipeline first — most "drift" is a feature-code bug**, not real shift.
Fairness audits fail in opposite directions at once: as you split into intersectional subgroups, sample sizes collapse and **variance explodes — you flag noise in small groups and miss real disparity in large ones**. A model fair for "women" and fair for "Black users" can be unfair for "Black women" specifically. Use size-adaptive testing (Wald for large n, Bayesian for small) and report CIs per subgroup, not point gaps. And accept the impossibility: demographic parity and equalized odds can't both hold when base rates differ — pick the metric your harm model justifies, don't average them.

Go deeper: Hamel Husain & Shreya Shankar, "LLM Evals: Everything You Need to Know" (hamel.dev/blog/posts/evals-faq); "How to Correctly Report LLM-as-a-Judge Evaluations" (arXiv:2511.21140).
