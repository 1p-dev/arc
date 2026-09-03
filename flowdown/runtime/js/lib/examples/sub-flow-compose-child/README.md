# Reference flow: sub-flow-compose-child

The CALLEE in the sub-flow composition shape. A small, direct-callable flow
that the parent ([`sub-flow-compose`](../sub-flow-compose/)) invokes via
`rt.askFlow`. Read the parent's README first for the full picture.

## What it does

Estimates a shipping quote. Given `{ weightKg, distanceKm, priority }` it
returns a structured `Quote` — `{ ok, quoteId, costMinor, currency, etaDays,
breakdown }`. No human in the loop, no suspend: a direct-callable flow runs to
completion in one invocation and hands back a typed result the caller reads as
an `ask.completed` event.

## The direct-callable shape

| Trait | This flow |
|---|---|
| Trigger | none — `directCallable: true`, run via `rt.askFlow` or a manual direct invocation. |
| `rt.reason` | `"direct"`. `main` handles that branch; any other reason returns `UNSUPPORTED_REASON`. |
| Input | typed via `## Entry Point` → `manifest.entryPoint.inputSchema`, re-validated in `main` with `validateEntryPointInput` (which applies the `priority` default). |
| Output | `rt.result(quote)` — a structured object, not a side effect. |

## The files (and what each one teaches)

| File | Teaches |
|---|---|
| `artifact.mjs` | Direct-callable orchestration: handle `rt.reason === "direct"`, validate input (schema + domain), compute, `rt.result`. Thin. |
| `business-logic.mjs` | **Pure** domain rules: validate the input, compute the quote, derive a deterministic id. No `rt`, no IO, no clock. |
| `business-logic.test.mjs` | Unit tests for the pure rules — fast, no mocks. |
| `manifest.json` | Build manifest with `directCallable: true` and `entryPoint.inputSchema`. No trigger subscriptions. |

## The patterns to copy

1. **Typed entry point.** The input contract is a JSON Schema on the
   manifest AND re-validated in `main` with `validateEntryPointInput`, so a
   direct call that bypassed the runtime still fails fast and gets defaults.
2. **Two-stage validation.** Schema validation (shape + defaults) then
   domain validation (positivity, known enum) before computing.
3. **Pure computation.** The quote maths is a pure function with a
   deterministic id (no `Date.now()`), so it is trivially unit-testable.
4. **Structured result.** The flow returns an object via `rt.result`; the
   parent reads it from the `ask.completed` payload.

## Running the tests

```
node business-logic.test.mjs
```

The artifact imports `flowdown-runtime` as a bare specifier resolved via the
`examples/node_modules/flowdown-runtime` junction (set up once for the
reference examples). Run from inside this directory.
