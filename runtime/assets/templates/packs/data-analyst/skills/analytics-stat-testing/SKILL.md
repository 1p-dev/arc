---
name: analytics-stat-testing
parent: analytics-core
description: "A/B tests and effect estimation the way platform teams actually run them — SRM, variance reduction, peeking math, and the traps that fake wins live in."
metadata: {"player-one": {"emoji": "🧪", "always": false}}
disable-model-invocation: true
---

# Statistical testing

Branch of `analytics-core`. Load when a finding needs an effect size *with* an honest range, or someone wants to call an A/B test. The basics (p-values, "significance ≠ practical", report the interval) are assumed — here is what teams running thousands of experiments learned the hard way.

**Run the SRM check before reading any result.** Chi-square the actual split vs the intended one (50/50, etc.). p < 0.001 on that test = Sample Ratio Mismatch — a randomization/logging/bot-filtering bug, not a finding. An SRM invalidates the whole experiment; the headline metric is meaningless until you find the cause. This is the highest-value guardrail at Microsoft/Booking/Airbnb and is checked first, not last.

**Twyman's law: any figure that looks remarkable is probably wrong.** A surprisingly large lift is more likely instrumentation/dedup/data-loss than a real effect. Big wins earn *more* scrutiny, not a victory lap.

**Peeking destroys your false-positive rate.** Repeatedly checking a fixed-horizon test and stopping when p < 0.05 pushes the real Type-I rate from 5% toward ~25%+. Two legitimate fixes: (1) fix the horizon up front and only read it at the end, or (2) use **always-valid inference** — group-sequential / alpha-spending (Spotify) or confidence sequences (Netflix's anytime-valid CIs). These widen the bar so you *can* monitor continuously. A dashboard showing a running p-value with no correction is the trap.

**The unit of randomization ≠ the unit of analysis.** Randomize by user but measure per-session or per-request, and a naive t-test understates variance and manufactures significance. Use the **delta method** (or cluster-robust SEs — they are algebraically equivalent) for ratio metrics like CTR = clicks/sessions. This is the most common silent false-positive generator in practice.

**Variance reduction beats a bigger sample.** **CUPED** regresses out a pre-period covariate (usually the same metric, pre-experiment); a typical 30-50% variance cut means the same power at half the users or half the duration. CUPAC swaps the linear adjustment for an ML prediction. Free sensitivity — reach for it before asking for more traffic. CUPED is just regression adjustment: the delta method, CUPED, and OLS-with-covariates are the same machinery.

**Heavy-tailed metrics (revenue, watch-time) need outlier handling pre-registered.** One whale can flip the result. Winsorize at the 99th/99.9th percentile (cap, do not drop), computed on the **pooled** groups, and decide the cap during planning so it is in the power calc — not after seeing who won.

**A bare "significant" result from a noisy or underpowered test is worse than nothing.** When power is low, the significance filter guarantees the surviving estimate is *inflated* (Type-M, often 2-3×) and can have the wrong sign (Type-S). Do not propagate the point estimate from a thin test as if it were the truth.

**Short tests lie about long-term effects.** Novelty inflates early treatment metrics (users poke the new thing, then stop); primacy understates them (benefit only lands after habituation). A 1-2 week test is not steady state. Confirm direction with a long-running holdout before claiming durable impact.

**Multiplicity is everywhere, not just multi-arm tests.** Many metrics × many segments × many peeks = guaranteed spurious "wins." Pre-register one **OEC** (overall evaluation criterion) plus **guardrail metrics** (latency, crashes, unsubscribes) that can *block* a ship even when the OEC moves. Subgroups found after the fact are hypotheses, not results.

**Causation still needs a design.** Randomization (or a defensible quasi-experiment: diff-in-diff, regression discontinuity, instrument) is what licenses "X caused Y." Watch for interference — marketplace and social tests violate SUTVA because treated units affect controls; switchback or cluster randomization, not user-level, is the fix there.

Go deeper: Kohavi, Tang & Xu, *Trustworthy Online Controlled Experiments* (the practitioner bible — SRM, OEC, Twyman). Deng et al., "Improving the Sensitivity of Online Controlled Experiments by Utilizing Pre-Experiment Data" (the original CUPED paper, Microsoft 2013).
