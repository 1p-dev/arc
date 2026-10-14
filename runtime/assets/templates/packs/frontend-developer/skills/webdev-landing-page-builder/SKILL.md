---
name: webdev-landing-page-builder
parent: frontend-core
description: "Conversion landing pages — fast first-paint hero/CTA and A/B variants that survive contact with statistics."
metadata: {"player-one": {"emoji": "📄", "always": false}}
disable-model-invocation: true
---

# Conversion landing pages

frontend-core owns the CWV budgets, INP, semantic/a11y gates, and the server/client boundary. This branch is the conversion-and-experiment layer on top. Don't restate the vitals — earn them on a page whose whole job is one decision.

## The first paint is the conversion

- **Message match is the largest single lever**, ahead of any CTA-colour tweak. The H1 must echo the ad/email/search term that sent the visitor — same promise, near-same words. Break scent and they bounce before reading. One promise above the fold, described plainly; the clever slogan is the enemy.
- **1:1 attention ratio.** One campaign goal → one action. Every extra link (global nav, footer menu, "learn more") is a leak — strip the nav on paid-traffic pages.
- **Form friction is measurable, not vibes.** Each field removed lifts completion; default to 3–5 fields and justify any sixth. Never lazy-load the form framework — a form that paints late is a form that isn't filled.

## Fast first paint, the parts that bite

- **Anti-flicker snippets are the silent LCP killer.** Client-side A/B tools (Optimizely, AB Tasty, Mutiny, VWO) hide the whole `<body>` with `opacity:0` until their JSON loads, then reveal — default reveal timeout ~4s. Real case: Adroll's LCP went 2.7s → 6.0s purely from the body-hide, despite render finishing at 2.9s. Fix: render variants **server-/edge-side** (no flicker, no snippet); if stuck client-side, hide *only the mutated elements* (`h1`, the CTA), never `body`.
- **Preload ≠ priority.** A viewport image stays Low priority until Chrome finishes layout — too late. Put `fetchpriority="high"` on the *one* LCP element (Etsy +4%, 20–30% in lab); `<link rel=preload>` only fixes *discovery* (CSS-background heroes), so add `fetchpriority=high` there too. Boosting everything boosts nothing — pair it with lowering priority on below-fold/3p assets. Never `loading=lazy` the hero.
- Inline the critical hero CSS in `<head>`; defer/remove third-party tags (analytics, chat, pixels each cost ~100–200ms and often block the main thread the CTA needs).

## A/B variants that survive statistics

The trap is calling a winner that isn't one. ~1 in 8 tests reaches real significance; **≥80% of "winners" don't replicate.**

- **Peeking destroys validity.** Repeatedly checking a fixed-horizon test inflates false-positive rate from 5% to 40%+. In A/A tests (identical pages) over half cross 95% "significance" at some point. Either pre-commit sample size *and* duration and don't look until done, or use a tool with **sequential / always-valid inference** built for continuous monitoring.
- **Run ≥2 full business cycles, rounded to whole weeks** (21 days not 15) — behaviour swings by weekday. A fresh design draws a **novelty spike that decays in 1–3 weeks** for returning users; a "12% lift" at day 3 can be 0% by week 3.
- Set a Minimum Detectable Effect up front (power 0.8, α 0.05); it sizes the test. A 2% lift that needs a dev sprint and doesn't move revenue is a loss — test the headline / offer / proof, not the button radius.

Go deeper: DebugBear — "Anti-Flicker Snippets From A/B Testing Tools And Page Speed" (the body-hide mechanism, measured); Evan Miller — "Simple Sequential A/B Testing" (the peeking fix from first principles).
