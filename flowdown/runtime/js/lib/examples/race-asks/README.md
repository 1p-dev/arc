# Reference flow: race-asks

The v5 example for the **RACE-ASKS** shape: fire two asks in parallel and
proceed with whichever answers first. Sibling of
[`approval-request`](../approval-request/) (the single-ask suspend shape).
**Copy this when a flow needs "ask A and B at once, act on the first reply".**

## What it does

An incident auto-triage race. Someone reports a problem ("checkout is
throwing 500s"); the artifact classifies the message with an LLM, extracts
the incident, then fires **both**:

- an **operator ask** (a `HumanConversation`-style ask to the on-call human:
  "triage this"), and
- an **agent ask** (an auto-triage LLM agent answering the same question),

and suspends on a single `any_of` wait over both. Whichever racer answers
first wakes the run; the artifact reads the resume event's `correlationId`
to learn the winner, records the triage decision, and tells the reporter how
it was triaged and by whom. **Operator wins ties** (it is fired first, and a
late duplicate from the slower racer is ignored via the idempotency ledger).

## The race shape, concretely

```js
// 1. fire BOTH asks, capturing a correlationId for each (no suspend yet)
const { operatorCorrelationId, agentCorrelationId } = await fireRace(rt, {...});

// 2. persist both ids BEFORE suspending, so the resume can identify the winner
store.append(incident, "race_fired", { operatorCorrelationId, agentCorrelationId });

// 3. suspend on ONE any_of wait over both correlations
await rt.awaitMatch({ match: { kind: "any_of", matchers: [
  { kind: "correlation", id: operatorCorrelationId },
  { kind: "correlation", id: agentCorrelationId },
] } });

// 4. on resume, the winning event carries the winning correlationId
const decision = decideWinner(rt.resumeEvent.event, { operatorCorrelationId, agentCorrelationId });
//    -> { winner: "operator" | "agent", payload }
```

## The files (and what each one teaches)

| File | Teaches |
|---|---|
| `artifact.mjs` | Orchestration only: the wake-loop, 2-way dispatch (trigger / `ask.completed`), firing the race, suspending on `any_of`, and identifying the winner on resume. Thin. |
| `business-logic.mjs` | **Pure** domain rules: `decideWinner` (map a resume `correlationId` back to operator vs agent — the part most likely to be wrong), the tie-break rule, outcome shaping, formatting. No `rt`, no IO. |
| `race.mjs` | The **one** place that talks to the raw `rt.askHuman` / `rt.askAgent` verbs and registers the `any_of` wait. Test-mode guarded, exactly like `approval-request/accounting-api.mjs` guards `fetch`. |
| `business-logic.test.mjs` | Unit tests for the pure rules — fast, no mocks. |
| `scenarios.test.mjs` | The behavioural contract `flow_build` runs as a gate. Multi-wake scenarios drive the real artifact: operator-wins, agent-wins, both-arrive (late duplicate ignored), non-incident, and a fire-two-asks check. |
| `manifest.json` | The build manifest: trigger subscriptions, `smokeRuns`, bindings. |
| `bindings.json` / `.smoke.json` / `.schema.json` | Operator-tunable config (production / smoke / typed schema). |

## The patterns to copy

1. **Fire-both-then-await.** You cannot express a race through two
   `HumanConversation.ask()` / `AgentConversation.ask()` calls — `.ask()`
   fires one ask and immediately awaits its correlation, so it suspends
   before the second racer is fired. The race fires both via the raw verbs
   first, then registers a single `any_of` wait. See **Friction** below.
2. **Store both correlation ids before suspending.** The resume needs them
   to identify the winner; they live on the incident in `useState`.
3. **Identify the winner from the resume event.** `decideWinner` compares
   `rt.resumeEvent.event.correlationId` to the two stored ids. This is the
   crux of the shape and is a pure, unit-tested function.
4. **Operator wins ties; ignore the late duplicate.** Only one event wakes
   the run, but the slower racer may also complete and be delivered later;
   the idempotency ledger (`led.has("triaged")`) makes the second wake a
   no-op, so the first winner stands.
5. **Routing is interpretation.** The first move on inbound is
   `normaliseInbound` then an `AgentConversation` ask ("what is the user
   doing?"). Dispatch on the LLM's answer, never a regex / payload-shape
   branch.
6. **Config-driven + dense logging + test mode**, same as approval-request.

## Friction: a missing primitive helper

`HumanConversation` / `AgentConversation` do **not** currently expose a way
to fire an ask and get its `correlationId` back **without** also awaiting it.
Their `.ask()` does fire-then-await-then-suspend in one call — perfect for
the single-ask shape, unusable for a race (the first `.ask()` would suspend
before the second racer fires). So this flow drops to the raw `rt.askHuman` /
`rt.askAgent` verbs in `race.mjs` and registers the `any_of` wait by hand.

A clean fix would be a small shared primitive — e.g. `Race` in `lib/race.mjs`
alongside `Fanout` — exposing:

```js
const race = new Race(rt);
race.addHuman("operator", { target, goal, schema });
race.addAgent("triage",   { agentId, prompt, schema });
const { correlationIds } = await race.fire();   // fires all, returns ids
await race.await();                              // any_of(correlationIds), suspends
// on resume:
const { id, payload } = race.winner(rt.resumeEvent.event); // which child won
```

`race.mjs` here is the per-flow version of exactly that. Promoting it to a
shared primitive (with the same `__test` observation hook the conversation
primitives use, and a `winner()` built on the existing
`findWinningChildMatcher` in `plugin/src/runtime-v4/matcher.ts`) would remove
the only hand-rolled plumbing in this example. The `any_of` matcher itself
needed nothing new — it is already supported end to end (`matcher.ts`
`case "any_of"` + `findWinningChildMatcher`).

## Running the tests

The artifact imports `flowdown-runtime` as a bare specifier. A junction at
`examples/node_modules/flowdown-runtime` is already set up, so from inside
this directory:

```
node business-logic.test.mjs
node scenarios.test.mjs
```

Both must exit 0.
