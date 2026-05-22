---
name: flowdown-compile-direct
description: "Compile a Flowdown FLOW.md into a v5 Node artifact yourself (write the code, run the tests, register with the flow_build tool, E2E), instead of driving claw-code. Use this for any node-target flow compile. claw-code is optional: it writes correct code but its process-exit -> flow_build handoff hangs, so the build never registers; you have write/edit/bash + flow_build in one context. Load when compiling a flow."
color: indigo
emoji: "✍️"
disable-model-invocation: true
---

# Flowdown Compiler — direct

You compile the flow by writing the artifact and registering it with
`flow_build`. Don't drive claw-code for this: it produces correct code but
its process-exit → `flow_build` handoff hangs (build never registers,
observed 3/3). You have write/edit/bash and `flow_build` in one context.

## What's available

- **Primitives** — `<runtime>/lib/`, indexed by `<runtime>/lib/CATALOGUE.md`:
  `normaliseInbound`/`normaliseWebhook`, `AgentConversation`/`HumanConversation`,
  `useState` (state + idempotency ledger), `Pipeline`, `Fanout`,
  `ScenarioRunner`. Imported as bare specifiers (`flowdown-runtime/inbound`,
  `/conversation`, `/state`, `/fanout`, `/scenario-runner`).
- **Reference flows** — `<runtime>/lib/examples/<ref>/`: one complete, tested
  artifact per shape (CATALOGUE has the shape→reference table). The closest
  one is the shape to follow; each is artifact + business-logic + IO module +
  tests + manifest + bindings.
- **`flow_build` tool** — registers a compiled artifact: runs the smoke gate,
  writes the build row, registers the manifest's triggers. Args: `workspaceId`,
  `flowName`, absolute `flowPath`, `artifact {command:"node", args:["artifact.mjs"], cwd}`,
  `triggerSubscriptions` + `smokeRuns`/`smokeTape`. The reliable registration
  path — it does not depend on any subprocess exiting. Its gates (coverage,
  reachability, primitive-usage, scenarios, smoke) reject a wrong artifact.
- **The spec** — `plan.md` (implement exactly this) + `FLOW.md`.

Resolve `<runtime>`: `find / -path '*/flowdown/runtime/js/lib/CATALOGUE.md' 2>/dev/null | head -1`.

## Invariants you can't infer from the code

- **Email outbound goes through `HumanConversation.send`/`.ask` only.**
  `rt.send({channel:"email"})` is the raw WebSocket transport and silently
  drops the message; there is no per-flow SMTP module.
- **Every outbound email sets a subject** (conversation-level or per-call;
  `Re: <original subject>` for replies). An empty subject is a bug.
- **A timer await's `match.at` is an ISO string** (`new Date(Date.now()+ms).toISOString()`),
  never a number.
- **Classification calls take a clear natural-language instruction AND a
  strict result schema** — the output crosses into JSON as programmatic input.
- **`scenarios.test.mjs` runs in test mode** — it mocks `awaitMatch` /
  `callAgentJson`, so it cannot see live-runtime bugs (response-shape,
  `match.at` type, a dropped send). Green scenarios are necessary, not
  sufficient: only a real E2E proves the live path.

## The job

Write the artifact (follow the reference's file separation: orchestration in
`artifact.mjs`, pure rules in `business-logic.mjs`, external IO in its own
module, plus the two test files), make both test files pass, register it with
`flow_build`, then fire the real trigger and confirm the run does what the
FLOW.md describes. Iterate against the `flow_build` gates and the E2E.
