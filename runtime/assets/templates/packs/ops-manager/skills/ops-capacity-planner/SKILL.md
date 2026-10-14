---
name: ops-capacity-planner
description: "Forecast workload, set defensible utilisation targets, and time scaling moves before utilisation tells you it's too late."
parent: ops-core
metadata: {"player-one": {"emoji": "📊", "always": false}}
disable-model-invocation: true
---

# Capacity planning

ops-core already establishes that queue time explodes past ~80–85% and to plan for slack. This is the mechanics: *why* the wall sits where it does, *where it moves*, and *when* to add or shed people.

## Variability sets the wall, not just load (Kingman / VUT)

Wait time ≈ `[ρ/(1−ρ)] × [(Ca²+Cs²)/2] × mean-task-time`. Three multiplied levers — utilisation, variability, task size. The trap: people treat the ~80% threshold as fixed. It isn't. **Variability moves the wall.** A studio with spiky intake and wildly varying job sizes (high Ca², Cs²) hits gridlock at 65%; one with steady, uniform work safely runs at 85%. So before hiring, ask whether the problem is too little capacity or too much variance — cutting variance (smaller, similarly-sized jobs; smoothed intake; killed rush-job exceptions) buys the same relief as a head, for free. At high utilisation, eliminating variability roughly halves the queue; at low utilisation it barely moves it. Match the lever to where you are.

## Small teams hit the wall earlier (pooling)

The 80% rule assumes a large pool — it does not transfer to a 3-person team. A shared queue across many people statistically smooths arrival/service spikes; a tiny team has no buffer, so one person off sick or one job blowing up sends wait time vertical. **A 3-person team safely sustains nearer 65–70%; a 20-person pool can push higher.** And pulling one person off a small team is not a linear loss — dropping a 5-person team from 80%→90% more than *doubles* delivery wait. The smaller the team, the more violently each scaling decision swings flow; size the slack to the team, not to a global benchmark.

## Utilisation is lagging — steer by leading signals

Billable utilisation is a financial *result*, visible only after the problem has built for months. Steer by leading indicators:
- **Queue/WIP size** reacts instantly to load; cycle time only reveals the problem after delay has propagated. Watch the queue, not the clock.
- **Weighted pipeline → fractional demand.** Every pursuit above a close-probability threshold (~40%) contributes a probability-weighted partial staffing need. Forecast demand *per role/skill* — aggregate hours hide that you're short on one discipline and benched on another.
- **Backlog-weeks of coverage** and **new-pipeline-creation rate** (declining new pipeline today = a utilisation dip next quarter).

## Timing the scaling move (the asymmetry)

Hiring takes 30–60 days plus a ramp to even half-productivity (~3 months for skilled roles); a signed project needs staffing in 1–2 weeks. That gap is the whole problem — you cannot hire reactively into demand.
- **Hire ahead** only against probability-weighted pipeline, and price the bench: idle cost = loaded weekly cost × people × weeks; flag anyone benched past ~30–45 days for redeploy/cross-train.
- **Hire behind** (sign-then-staff) carries zero bench but forces you to refuse or delay work — viable only with contractor/freelance surge capacity as the shock absorber.
- Cross-training and a freelance bench absorb *variance*; permanent hires are for sustained baseline demand only.

## Current reality (2025–26)

PS billable utilisation hit an all-time low of **66.4%** (SPI Research, 509 firms / $63B), below the 70% healthy line. The market signal is over-hiring into soft demand, not under-capacity — default suspicion in 2026 is *too much bench and weak forecasting*, not "we need more people." Sustained >~85% = burnout/attrition risk; <~60% = margin problem.

Go deeper: Reinertsen, *The Principles of Product Development Flow* (queueing economics, cost-of-delay, WIP) · SPI Research / Kantata PS Maturity Benchmark (annual utilisation & margin data).
