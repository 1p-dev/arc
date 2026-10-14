---
name: game-economy-designer
parent: game-design-core
description: "The economy as one resource graph: where the real faucet hides, power-matching sources to sinks, the destruction lever, and a tuning sheet that propagates."
metadata: {"player-one": {"emoji": "💰", "always": false}}
disable-model-invocation: true
---

# Game economy design

game-design-core owns the sources-and-sinks gate and the pinch-point concept. Don't re-derive them. This is the part that bites in practice.

## The real faucet is usually not the one you named

The currency tap (quest gold, drops) is rarely where inflation comes from. The uncontrolled faucet is **items** — every player floods the market dumping unwanted loot at the price floor, so gear deflates to near-worthless while gold inflates. Audit the *item* graph as hard as the currency graph. The dominant sink in a healthy player-trading economy is **destruction**: EVE works because ships explode and must be re-bought, so players perpetually need each other. Bind-on-pickup / no-trade gear is the opposite — self-sufficiency kills demand, which kills the economy as surely as inflation does. Gold farmers are a signal, not a disease: players buy gold because their *time* is scarce, not their money — a paid shortcut past a faucet you set too slow.

## Power-match sources to sinks (Daniel Cook's value chains)

- Classify every source and sink by growth shape — **constant, linear, or exponential** — and match them. A linear faucet under an exponential sink starves late; the reverse inflates. This matters more than the absolute numbers.
- **Never substitute sink magnitude for sink power.** Plugging a leak with one giant fixed cost creates a pacing dead zone and breaks catastrophically if content length shifts. Add a sink that *scales*, not a bigger one-time bill.
- Treat any **positive feedback loop (reinvest resource → make more) as exponential** and design for the worst case — they always run hotter than the spreadsheet says.
- **Repeated content dies on the 4th run** (learn / practice / demonstrate, then boredom). Even a perfectly balanced trickle erodes — each identical reward gives less psychological value. Plan recharge or rotation, not just balance.

## Differentiated inputs are the difference between a choice and a tax

One undifferentiated currency feeding many activities → players solve for the single most efficient spend and ignore the rest; your economy collapses to one optimal path. **Multiple differentiated input resources** force engagement that pure efficiency would skip — that's what makes it a choice. (Metro Exodus runs its whole survival tension on two resources precisely because scarcity forbids the trivial optimum.)

## The tuning sheet that actually propagates

- **One global variables table** holds every range, weight, and min/max as named cells — the single source of truth. Nothing is typed twice; one weight change cascades everywhere.
- Column discipline: keep **manual inputs / distribution-curve transforms / pure formula** visually distinct (color-code them). Normalize raw inputs to 0–1, apply a distribution curve to spread clustered values, then map back through named min/max.
- **Goal Seek** back-solves one input to hit a target ("what drop rate yields this time-to-level"); **Solver** does it across many inputs at once. Use them instead of guess-and-check; double/halve an input to read sensitivity fast.
- The sheet *is* the config: export it to game data, don't retype numbers into the engine.

## Live signals worth instrumenting

Track **currency changing hands per player per day** (velocity) and **market liquidity** (how thin the order book is) — both move before prices visibly break; high-variance drops are the usual liquidity killer. The proven control loop is a **dynamic transaction tax**: an auction-house/trade fee that rises when velocity runs hot, falls when it stalls — a feedback sink, not a fixed one. Other scaling sinks that hold up: incremental upgrade costs that climb with the tap, content rotation across characters/heroes, and converting currency into non-renewable goods (the WoW Token's job).

## Won't do

Tune the named currency while the item faucet floods unwatched · plug a leak with one giant fixed sink · ship a single currency with one dominant spend · type engine numbers by hand instead of exporting the sheet · assume a balanced trickle stays engaging on repeat.

Go deeper: Daniel Cook, "Value Chains" (lostgarden.com, 2021) for power-matching and chain structure; Simon Ludgate, "The F-Words of MMOs: Faucets" (gamedeveloper.com) for why items, destruction, and time-scarcity are the real levers.
