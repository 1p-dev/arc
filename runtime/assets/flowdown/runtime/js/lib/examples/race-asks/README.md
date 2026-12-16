# Reference flow: race asks

Use this reference when a flow asks one human and one agent the same structured question in parallel, then acts on the first valid answer.

## Shape

1. Normalise and classify the inbound message.
2. Persist the incident.
3. Call `fireRaceAndSuspend` from `flowdown-runtime/race` with a human racer, an agent racer and one shared result schema.
4. Return without calling `rt.result`, so the registered `any_of` wait remains live.
5. On resume, call `resolveRaceWinner` and act once on `human`, `agent` or timeout.
6. Guard the effect with the state ledger so a late duplicate cannot replace the first winner.

The shared race primitive owns correlation IDs, state persistence, the `any_of` wait and winner decoding. Do not copy a per-flow race helper or hand-assemble this plumbing.

## Files

| File | Purpose |
|---|---|
| `artifact.mjs` | Trigger/resume dispatch, shared race primitive wiring, state and notifications |
| `business-logic.mjs` | Pure incident validation and outcome formatting |
| `business-logic.test.mjs` | Pure-rule tests |
| `scenarios.test.mjs` | Human win, agent win, late duplicate, non-incident and fire-two behavioural cases |
| `manifest.json` | Current email trigger and independent acceptance cases |
| `bindings*.json` | Operator-tunable defaults and schema |

## Important details

- The primitive names the human correlation `<ref>:human`, not `<ref>:operator`.
- The first delivered winner remains authoritative. A later completion is ignored by the ledger.
- Human and agent racers use the same strict result schema.
- Every email ask and notification has an explicit subject.
- Scenario observations come from the shared primitive's `__test` hook, so tests cannot drift onto a deleted local helper.

## Run

```text
node business-logic.test.mjs
node scenarios.test.mjs
```

Both commands must exit zero.
