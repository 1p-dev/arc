# Reference flow: approval-request

The canonical v5 example. **Copy this when compiling a human-facing flow.**
It is deliberately complete: every file the compiler emits, every v5
pattern, all passing tests.

## What it does

An expense reimbursement flow. A requester emails ("approve £200 for a
monitor"); the artifact classifies the message with an LLM, extracts the
request, asks the operator to approve, and on approval calls an external
accounting API, then waits on a webhook for the payment to settle before
telling the requester it's done.

## The files (and what each one teaches)

| File | Teaches |
|---|---|
| `artifact.mjs` | Orchestration only: the wake-loop, 3-way dispatch (trigger / `ask.completed` / `webhook.fired`), and wiring the primitives to the rules. Thin. |
| `business-logic.mjs` | **Pure** domain rules (validate, escalate, build payload, format). No `rt`, no IO. The part most likely to be wrong, isolated so it's trivially testable. |
| `accounting-api.mjs` | The **one** place that does external IO. Uses an approved `rt.credentials` binding, guards the real call behind test mode, and returns a typed result. |
| `business-logic.test.mjs` | Unit tests for the pure rules — fast, no mocks. |
| `scenarios.test.mjs` | The behavioural contract `flow_build` runs as a gate. Multi-wake scenarios drive the real artifact and assert on primitive observations. |
| `manifest.json` | The build manifest: trigger subscriptions, `smokeRuns`, bindings. |
| `bindings.json` / `.smoke.json` / `.schema.json` | Operator-tunable config (production / smoke / typed schema). |

## The patterns to copy

1. **Routing is interpretation.** The first move on inbound is
   `normaliseInbound` (address bits) then an `AgentConversation` ask
   ("what is the user doing?"). Dispatch on the LLM's answer. Never a
   regex or payload-shape branch.
2. **Separation.** Orchestration / pure rules / external IO are three
   files. The artifact stays a thin wake-loop.
3. **Idempotency.** External effects (the API call, each notify) are
   guarded by a `useState` ledger so a duplicate wake can't double-fire.
4. **Webhook + wait.** Register a webhook, hand its URL to the external
   system, suspend on `awaitMatch({kind:"webhook"})`, resume on
   `webhook.fired`.
5. **Config-driven.** Every prompt, threshold, URL, timeout, and the
   reasoning agent id is in `defaultConfig` / `bindings.json`. No
   hardcoded business values.
6. **Dense logging.** Every wake, branch, ask, side effect, and terminal
   logs with structured data.
7. **Test mode.** The primitives dry-run automatically; `isTestMode()` in
   `accounting-api.mjs` guards only the direct `fetch`.

## Running the tests

The artifact imports `flowdown-runtime` as a bare specifier (the compile
worker symlinks it into the flow's `node_modules`). To run locally, link
it once:

```
node -e "const fs=require('fs'),p=require('path');const nm=p.resolve('../node_modules');fs.mkdirSync(nm,{recursive:true});fs.symlinkSync(p.resolve('../../..'),p.join(nm,'flowdown-runtime'),'junction')"
node --test business-logic.test.mjs
node scenarios.test.mjs
```
