---
name: product-metrics
parent: product-core
description: "Reading whether a change moved behaviour: North Stars that decompose, instrumentation that doesn't rot, and the experiment traps that ship phantom wins."
metadata: {"player-one": {"emoji": "📈", "always": false}}
disable-model-invocation: true
---

A capable agent already knows "pick a North Star, build a funnel, instrument events." The value is in what breaks.

## North Star: the test is decomposability, not inspiration
A North Star is only useful if it factors into an input tree where each leaf maps to work a team can do this quarter. "Knowing the number is not the same as knowing what to do about it" — if you can't draw the line from a leaf metric to someone's roadmap, the NSM is decoration. Revenue is a guardrail, never the NSM: it lags by months, so by the time it moves the cause is cold. The NSM must be a *leading* proxy for delivered value, expressed in user-value units (messages sent, nights booked, weekly active teams) not company-value units. And it is stage-dependent — a seed-stage NSM (activation) becomes actively misleading at scale (where retention/expansion dominate). Re-derive it when the growth model changes; a fixed-forever North Star is a tell.

## "Aha moment" magic numbers are correlations cosplaying as causes
"7 friends in 10 days" was a rallying mantra, not a law — it could as easily have been "5 in 1 day." These thresholds are correlations with retention found by looking at users who *already* retained. Driving non-retaining users to hit the number does not import the retention; you're often selecting for users who were going to retain anyway. Use the magic number to focus onboarding, then prove the lift with a holdout, not with the correlation that found it.

## Retention curve shape > any single retention number
Plot N-day (or weekly) retention by signup cohort. The diagnostic is whether the curve **flattens** — a curve that keeps declining toward zero means no PMF regardless of how high week-1 looks; a flat asymptote (or an upward "smile" from resurrection) is the PMF signal. A great week-1 with a sloping tail is a worse product than a mediocre week-1 that plateaus.

## Instrumentation rots silently — the two worst failures throw no error
Naming drift (`clicked_button` vs `button_clicked`, `Song Played` vs `song played` — most tools treat case/format variants as *different events*, silently fragmenting one metric) and **identity fragmentation** (inconsistent `distinct_id` across anonymous→logged-in, a missed `identify()` call) are the costliest because nothing alerts. Defenses that actually hold: an `object action` past-tense convention with a *restricted verb list*, event/property names as fixed strings (never built dynamically), and the tracking plan wired into **CI / PR review** — a plan in a spreadsheet drifts, a plan in CI holds. Use `$set_once` for immutable acquisition facts (referral source, signup date); `$set` overwrites them and you lose original-channel attribution forever. Keep ~10-200 events; client SDKs lose 25-40% to ad blockers, so server-side-instrument your handful of core KPIs.

## Reading a change: Twyman's Law and the phantom-win traps
A surprising result is far more likely a bug than a discovery — a big unexpected metric move means *check the instrumentation, leak, or SRM first*. **Sample Ratio Mismatch** (observed split ≠ intended split) invalidates the whole test; run the chi-square check on every experiment before reading any other metric. Phantom wins: **novelty/primacy effects** make a change look like a winner in week 1 purely because it changed — plot effect size over time and segment new vs returning before trusting it. And most tests are **underpowered**: ~71% never reach significance and only ~1 in 8 produces a real lift, so an underpowered "win" overstates its effect (winner's curse) — ship rule is *significant AND effect above your pre-set MDE*, else it underperforms its projection in production. Pair every primary-metric win with guardrails (latency, error rate, complaint/uninstall rate); a revenue win that quietly degrades a guardrail is a loss in disguise.

## When you can't randomise
Pure pre/post is confounded by seasonality and concurrent launches. Use a comparison cohort that didn't get the change (difference-in-differences) or comparative interrupted time series — the question is whether the treated group deviates from its own *baseline trend* more than an untreated lookalike does. Watch Simpson's paradox: an aggregate move can reverse inside every segment when mix shifts, so check segments before believing the average.

Go deeper: Kohavi, Tang & Xu, *Trustworthy Online Controlled Experiments* (SRM, OEC, Twyman's Law, ch. 21); Lenny Rachitsky / Reforge on North Star decomposition and stage-dependence.
