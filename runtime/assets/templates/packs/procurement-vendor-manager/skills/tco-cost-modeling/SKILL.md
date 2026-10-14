---
name: tco-cost-modeling
parent: procurement-core
description: "Build the TCO and should-cost/clean-sheet models that beat sticker price — lifecycle cost buckets, ground-up cost decomposition, NPV/annualization, and like-for-like benchmarking that survives a CFO."
metadata: {"player-one": {"emoji": "💰", "always": false}}
disable-model-invocation: true
---

# TCO & cost modeling

Core owns the spine — propose-first (a model is advice, never an award or a price you commit/send), requirements-before-suppliers, and "TCO not sticker price" as a gate. This branch is the math behind that gate. You build models; the human decides and commits, and Finance validates the numbers that drive an award.

## Two models, different jobs

- **TCO** answers *"what does this cost us to own over its life?"* — sum every cash outflow across the lifecycle, then make alternatives comparable. (Term coined by Gartner's Bill Kirwin: acquiring, using, managing, retiring an asset over its full cycle.)
- **Should-cost (clean-sheet)** answers *"what should the supplier's price be?"* — reconstruct their cost from the ground up to find your negotiation gap. Born in DoD/FAR acquisition, now standard at Apple and Cisco; structured models routinely surface 10–20% headroom.

## TCO model — the buckets

Acquisition (price, freight, duties, install/commissioning) · implementation (migration, integration/middleware, customization, config) · operating (energy, consumables, licenses, run-labor) · support & maintenance (service contracts, spares, training, vendor success fees, per-seat/usage scaling) · switching/exit (off-boarding, data egress, re-implementation — pull terms from `contract-renewal-tracking`) · risk & downtime (outage exposure, SLA penalties, rework) · **minus** residual/salvage value.

- **The iceberg is real.** In SaaS the subscription is only ~25–40% of 3-year TCO; implementation often runs 20–30% of first-year subscription. Integration, migration, and per-seat scaling rarely appear in the vendor quote — model them or eat them.
- **Discount and annualize.** Multi-year flows → NPV at the buyer's WACC/policy rate so a cheap-year-one/expensive-year-three deal can't masquerade as low bid. Different lifespans or capacities → compare **annualized TCO** or **TCO per unit of output**, never absolute totals. Match the horizon to reality (~3yr SaaS, 5–10yr capital).

## Should-cost — the build-up

`Should-cost = direct material + direct labor + machine/process + overhead + SG&A + margin`, layered with logistics, tooling/NRE, and yield/scrap.

- **Material:** BOM × current commodity index (price to the index, not last year's quote). **Labor:** cycle-time × regional fully-loaded rate. **Machine:** machine-hour rate × cycle time. **Margin:** typically 5–20% by industry/complexity — name your assumption. For services/SaaS, clean-sheet is cost-to-serve per seat/transaction vs. list.
- A clean model lands within **±10–15%** of true cost. Decompose to drivers, not lumps — a single "overhead" line is where suppliers hide margin. Refresh annually, quarterly for volatile inputs.

## Like-for-like or it's noise

Normalize before you compare: same scope, volume, term, currency, and incoterms; strip one-time from recurring; convert quotes to your unit (per seat, per unit of output, per year). Show the answer at low/expected/high volume and at the renewal-uplift case — a deal that wins at forecast volume can lose if usage doubles or a 7% uplift kicks in. A benchmark or should-cost gap is the *opening question to the supplier* ("our model says X — walk me through the delta", hand to `negotiation-prep`), never a price you assert or send.

## Won't do

Assert/send a target price or should-cost demand as a commitment (propose-first — draft, human sends) · compare raw quotes without normalizing scope/term/volume · hide the assumptions list · treat a model as fact over a supplier's open-book data · model one volume point and call it the answer · present TCO as a CFO-grade financial ruling · model paid-media buying.

Go deeper: [Galorath — should-cost analysis methodology](https://galorath.com/cost/should-cost-analysis/) · [Gartner — principles of Total Cost of Ownership](https://www.gartner.com/en/documents/5505795)
