# Reference flow: sub-flow-compose

The canonical v5 example of the **SUB-FLOW COMPOSITION** shape. **Copy this
when compiling a flow that delegates work to another flow.** A PARENT flow
that routes a human-written trigger via the LLM, calls a CHILD flow with
typed input, awaits the child's typed result, and acts on it.

The child it calls lives in
[`sub-flow-compose-child`](../sub-flow-compose-child/) — read that README for
the callee side.

## What it does

A shipping-quote concierge. A requester emails ("quote shipping 5kg over
200km express"); the parent classifies the message with an LLM, extracts the
parameters, then calls the `sub-flow-compose-child` flow via `rt.askFlow` to
compute the quote. When the child returns, the parent notifies the operator
with the combined outcome (the request plus the child's quote, or the failure
reason).

## The composition shape: askFlow mirrors askHuman

```js
// 1. Call the child with typed input + a result schema. Returns a correlationId.
const { correlationId } = await rt.askFlow({
  flowName: config.childFlowName,
  input: childInput,                 // typed, matches the child's entry point
  schema: CHILD_RESULT_SCHEMA,       // shape we expect the child's rt.result to satisfy
  callerStep: "quote_child",
});

// 2. Suspend on the correlation — exits the process until the child's terminal.
await rt.awaitMatch({ match: { kind: "correlation", id: correlationId } });

// 3. On RESUME, the child's result arrives as an `ask.completed` event whose
//    payload IS the child's rt.result. Read it the same way HumanConversation
//    reads an operator reply.
const event = rt.resumeEvent?.event;            // { kind: "ask.completed", payload }
const childResult = event.payload;
```

This is the same ask -> suspend -> resume cycle as the reference
approval-request flow's operator ask — only the callee is a flow, not a
human, so there is no `HumanConversation` wrapper; the parent calls
`rt.askFlow` directly and reads the resume event itself.

## The files (and what each one teaches)

| File | Teaches |
|---|---|
| `artifact.mjs` | Orchestration only: 2-way dispatch (trigger / `ask.completed`), routing via the LLM, the `askFlow` -> `awaitMatch` -> resume cycle, reading the child's result payload, idempotent operator notify. Thin. |
| `business-logic.mjs` | **Pure** rules: the parent->child CONTRACT — `buildChildInput` (shape the typed input) and `interpretChildResult` (read the typed result), plus `summariseOutcome`. No `rt`, no IO. |
| `business-logic.test.mjs` | Unit tests for the pure rules — fast, no mocks. |
| `scenarios.test.mjs` | The behavioural contract `flow_build` runs as a gate. Uses a custom `makeRt` with an `askFlow` stub and the multi-wake form to feed the child's result as a synthetic `ask.completed`. |
| `manifest.json` | Build manifest: trigger subscriptions, `callsFlows`, `smokeRuns` (with `ask_flow` tape entries). |
| `bindings.json` / `.smoke.json` / `.schema.json` | Operator-tunable config (production / smoke / typed schema). |

## The patterns to copy

1. **Routing is interpretation.** First move on inbound is
   `normaliseInbound` (address bits) then an `AgentConversation` ask. Dispatch
   on the LLM's answer, never on a regex / payload-shape branch.
2. **Validate before delegating.** The parent validates the extracted
   request before spawning a child run — a child call is a real side effect.
3. **Typed handoff both ways.** `buildChildInput` produces input matching the
   child's entry-point schema; `CHILD_RESULT_SCHEMA` declares what we expect
   back; `interpretChildResult` turns the payload into a decision.
4. **State across the suspend.** The request and the child's correlationId are
   persisted via `useState` so the resume wake can find them.
5. **Idempotent on resume.** The operator notify is guarded by a `useState`
   ledger so a duplicate resume can't double-notify.
6. **Config-driven, densely logged.** Child flow name, timeouts, prompts, and
   the reasoning agent id all live in `defaultConfig` / `bindings.json`; every
   wake, branch, ask, and side effect logs.

## Testing the parent->child handoff

The scenario runner's default mock `rt` only stubs the human / agent /
webhook primitives — it has no `askFlow`. So `scenarios.test.mjs` passes a
custom `makeRt` that adds an `askFlow` stub (records the call, returns a
`{correlationId}`). The child is **not** actually spawned in test mode;
instead each scenario uses the multi-wake form to drive the parent's resume
with a synthetic `ask.completed` carrying the child's result payload —
exactly how the reference flow feeds an operator reply on a later wake.

## Running the tests

```
node business-logic.test.mjs
node scenarios.test.mjs
```

The artifact imports `flowdown-runtime` as a bare specifier resolved via the
`examples/node_modules/flowdown-runtime` junction (set up once for the
reference examples). Run from inside this directory.
