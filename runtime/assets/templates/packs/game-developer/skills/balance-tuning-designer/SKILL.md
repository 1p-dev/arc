---
name: balance-tuning-designer
parent: game-design-core
description: "Balance for top-of-skill viability, not a flat win-rate table — read presence over win rate, respect statistical noise, change the cause not the symptom."
metadata: {"player-one": {"emoji": "⚖️", "always": false}}
disable-model-invocation: true
---

# Balance & tuning

game-design-core owns dominant-strategy avoidance, intransitivity, and playtest-as-hypothesis. This is the practitioner layer: the signals to read and the mistakes that cost a patch.

## Win rate is the worst signal you reach for first

- **Balance for top-of-skill viability, not a global 50%.** "Balanced" means a large number of options stay *viable in expert play* — not that every matchup is 5-5, not that the average player wins half their games. A pick can be weak for casuals and correct for pros (League accepts this: Amumu is strong in average play, near-absent at Worlds — same numbers ship for everyone, Iron to pro, so you cannot population-tune one knob). Decide which population a number serves *before* you move it.
- **Win rate lies in small samples.** A genuinely 5-5 matchup has only ~18% chance of landing exactly 10-10 over 20 games, and a real chance of *reading* like 7-3. At 200 games a 55% observed rate can hide a true rate of 48-62%. Don't nerf off one patch's win rate — you'll chase noise. Want ~500-1000 outcomes before a few-point delta is trustworthy.
- **Presence (pick + ban) beats win rate for power.** A truly broken pick gets *banned*, so its win rate looks fine while it warps every match. Track presence. Riot's live thresholds: nerf at >=95% presence in one patch (90% at majors), or >=85% across two patches; treat <5% presence as the "is this even viable" floor; a healthy meta keeps ~45% of the roster above 5% presence.

## The edges that move the needle

- **Fix the cause, not the symptom.** When a strategy dominates, find *why* it wins and nerf that lever; don't tax the player for being clever or shave the visible number. A character needing a *second* consecutive nerf means the first one missed the real cause.
- **Buff only what's weak at *all* skill levels.** Buffing something merely weak for casuals but fine up top breeds your next dominant. Prefer narrow single-target changes over systemic ones — systemic shifts have unbounded knock-on (League's Ardent Censer meta was a systemic change gone wrong).
- **Starting conditions must be fair; mid-game options need not be.** Character/faction picks and spawn loadouts must balance against each other. Things that *open up after* the match starts (map pickups, in-run drops) can be wildly unequal — that's drama, not imbalance.
- **Simulate before you playtest.** Self-play / RL agents (2025-26: simulation-driven level balancing, RuleSmith for asymmetric rule-sets) optimize toward a win-rate-parity target and surface *which lever* moves balance most — catching emergent interactions paper math misses, in hours not weeks. Treat the sim as a fast hypothesis generator; humans still confirm the *feel*.

## Won't do

Nerf off one patch's win rate · chase a global 50% instead of top-skill viability · shave the visible number instead of the cause · buff something only weak for casuals · prove asymmetry balanced without cross-matchup play or simulation.

Go deeper: Riot's [/dev: Balancing for Pro Play](https://www.leagueoflegends.com/en-us/news/dev/dev-balancing-for-pro-play/) (presence, thresholds) and Sirlin's [Balancing Multiplayer Games](https://www.sirlin.net/articles/balancing-multiplayer-games-part-1-definitions) (viability, sample-size noise).
