---
name: product-experiments
parent: product-core
description: "Size the riskiest assumption to the cheapest valid test, then defend the result against the ways experiments lie."
metadata: {"player-one": {"emoji": "🧪", "always": false}}
disable-model-invocation: true
---

# Product experiments

The default mistake is testing the wrong thing rigorously. Start by naming the one assumption that, if false, kills the idea, and pick the cheapest test that can actually falsify it — a fake-door/painted-door, concierge, or Wizard-of-Oz beats an A/B test when you're validating demand or solution value, not optimizing a live funnel. A/B tests answer "which is better"; they cannot answer "does anyone want this." RAT before MVP: learn-measure-build, not build-measure-learn.

## Reality of A/B testing

- **Most ideas lose or do nothing.** At Bing/Google ~10-20% of well-designed experiments win; Booking.com reports ~90% don't move the primary metric; revenue-tied tests win ~10%. A program with an 80%+ win rate isn't good — it's confirming priors and not reducing real uncertainty. Plan for failure as the modal outcome and design tests to *learn*, not to be right.
- **Velocity is the overrated lever.** Program value ≈ tests × win-rate × impact-per-win. Doubling test count is the smallest of the three. The real gains come from better hypotheses (upstream research) and testing high-leverage surfaces (pricing, onboarding, value prop) over button colors.
- **Twyman's Law: any result that looks amazing is probably a bug.** A surprise +20% is an instrumentation/logging error until proven otherwise. Investigate big wins as hard as big losses.

## Defend the result — experiments lie quietly

- **SRM (Sample Ratio Mismatch).** If your 50/50 split arrives as, say, 50.2/49.8 at scale, a chi-square test fails (p<0.001 is the alarm) and the experiment is invalid — randomization broke (bot filtering, redirect latency, lost telemetry). ~6% of tests at Microsoft had this silently. Check it *first*, before reading any lift; never "fix" by rebalancing.
- **Peeking inflates false positives.** Repeatedly checking a fixed-horizon test and stopping at first significance can push the real error rate toward ~30%. Either commit to a pre-computed sample size and duration, or use a method built for continuous looks (sequential / always-valid / Bayesian) — don't bolt one onto the other.
- **Run ≥1 full week, usually two.** Weekday/weekend and business cycles differ; a partial week is biased. Two weeks also lets **novelty** (curious clicks inflate new UI early) and **primacy** (regular users resist change early) decay so you measure steady-state, not the transient.
- **Trigger, then dilute.** Compute the effect only on users who actually hit the changed surface (triggered), then dilute back to the full population for the business number. Measuring the whole population washes out a real effect; quoting the triggered-only number overstates impact.

## Sharper moves

- **One pre-registered primary metric (the OEC)** plus guardrails (latency, crashes, unsubscribe, revenue). Many primary metrics = multiple comparisons = guaranteed spurious wins.
- **CUPED / variance reduction** uses pre-experiment data as a covariate to cut variance, often ~50%, reaching significance in roughly half the users/time — the cheapest way to test faster without weakening rigor.
- **Below ~1k conversions per arm, A/B is theater.** Low traffic: test bolder changes, lengthen duration, or switch to qualitative/painted-door methods rather than chasing a significance you'll never reach.
- **Replicate the surprising ones.** A genuinely important win that re-runs and holds is worth more than ten unreplicated p<0.05s.

Go deeper: Kohavi, Tang & Xu, *Trustworthy Online Controlled Experiments* (the practitioner bible); Kohavi & Deng, *Seven Rules of Thumb for Web Site Experimenters* (KDD 2014, free PDF on exp-platform.com).
