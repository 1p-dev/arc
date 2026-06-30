---
name: outbound-sequence
parent: outbound-core
description: "Orchestrate the touches: a signal-decay-paced multi-channel sequence where each touch adds a real angle, engagement branches it, and a breakup closes it clean."
metadata: {"openclaw": {"emoji": "🔄", "always": false}}
disable-model-invocation: true
---

# Cadence & sequence design

core owns the deliverability gates, volume ceiling, and hard kill lines (bounce >5%, reply <1% / 500). `outbound-signals` owns *which* trigger and its window; `outbound-infra` owns domains/warmup. This is purely how touches are paced, mixed, varied, and branched once you've decided to run a sequence.

## The 2025 inversion: pace by signal decay, not by calendar

A fixed 7-touch template treats a same-day pricing-page revisit identically to a name pulled off a list — and wastes the hot one. Cadence speed should track how fast the signal rots:
- **Behavioral (pricing / demo revisit):** act same-day; 3–4 short touches over ~5 days, then stop. The window *is* the sequence.
- **Job change / new hire in persona:** first touch inside 24h (2–3x reply lift); run ~2 weeks while they're tooling-shopping in the first 90 days.
- **Hiring post / tech-stack change:** slower burn, 10–14 / ~30 days.
A cold name with no signal gets the long, patient cadence; a hot one gets a short, fast one. Running the same template for both is the most common cadence mistake.

## Channel order inside a sequence

Phone is the backbone now, not garnish — in current mixed-channel programs it books the **majority** of meetings; email and social play support. A workable shape: Day 1 LinkedIn view + connect (no note) → same-day email → Day 2–3 call + voicemail + email → call attempts (no voicemail) days 5/7 → video only after some rapport (never touch 1) → ~Day 13 case-study email → final call → breakup. The channel switch is itself the pattern interrupt — it keeps you present without hammering one inbox toward the complaint ceiling.

## Every touch a new angle — and prove it

A bump with nothing new teaches them to ignore you. Each touch tied to a *different* lever: touch 1 the signal + one observation; mid-sequence a role/industry insight; later a proof point (named customer, short case); the breakup an invitation for feedback. **The swap test:** if you can replace the signal with a different one and the email still reads the same, the angle is fake — a generic template in a costume.

## Engagement must branch the sequence — static flows break the model

- A **reply pauses everything** and routes to a human. Never let automation fire touch 4 after someone answered touch 3.
- An **open/click but no reply** earns one well-timed accelerator, not the whole remaining queue.
- **Signal window closed, still silent** → move to monitoring/nurture, not more touches. Grinding past the window only feeds the complaint rate.

## The breakup earns its place

"Looks like the timing's off — I'll close the loop. If that changes, here's the one-liner." It assumes the no (loss aversion surfaces the real answer) and removes pressure, which is exactly why it restarts conversations. Mechanics: send **3–4 days** after the prior touch — under 48h reads desperate, past ~96h they've lost the context. High-reply touch, not a throwaway.

## Read the sequence by its numbers

Diagnose before you rework: low opens = list / subject (deliverability is core's lane, not yours to relitigate per-sequence); good opens but flat replies = the copy or the offer; replies but no meetings = the CTA or the targeting. Negative replies / "stop emailing me" are a *relevance* miss, not a volume one — fix targeting upstream, don't just slow down.

## Won't do

Run one template for hot and cold alike · email-only grinds · identical bumps · fire the next step after a reply · send video as touch 1 · push a silent prospect past the signal window · treat the breakup as filler.

Go deeper: Reachly *Signal-Based Outbound Playbook* (signal-decay windows, branching); Trellus *Sales Cadence Best Practices* (channel order + breakup mechanics).

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
