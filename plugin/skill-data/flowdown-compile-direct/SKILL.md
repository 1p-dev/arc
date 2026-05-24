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

Resolve `<runtime>`: find the catalogue, then take its **package root** (the `js/`
dir that holds `package.json`), NOT the `lib/` dir:
```bash
CAT=$(find / -path '*/flowdown/runtime/js/lib/CATALOGUE.md' 2>/dev/null | head -1)
RUNTIME=$(dirname "$(dirname "$CAT")")   # .../flowdown/runtime/js  (has package.json)
```

### Make bare specifiers resolve for the local test runs

`node business-logic.test.mjs` / `node scenarios.test.mjs` import bare specifiers
(`flowdown-runtime/inbound`, `/conversation`, `/race`, …), which Node resolves via
`node_modules/flowdown-runtime`. `flow_build` vendors that for the accepted build,
but it does not exist yet when you run the tests, so set it up first — **COPY the
runtime package root** (`$RUNTIME`, the `js/` dir that has `package.json` with the
`exports` map) into place:
```bash
mkdir -p node_modules && cp -r "$RUNTIME" node_modules/flowdown-runtime
```
**Copy, do not symlink** — the platform deliberately copies the runtime (not a
symlink) for stability and to avoid Windows symlink-privilege issues; see
`vendorRuntimeIntoFlow` / the "§ stable builds" note in flowArtifactRunner.ts. And
copy the **package root**, never `$RUNTIME/lib` — `lib/` has no `package.json`, so
Node falls back to looking for a non-existent `index.js` and the import fails. It
is the `package.json` `exports` map at the root that resolves both the bare import
and the `/subpath` imports. (`flow_build` re-vendors its own pinned copy at build
time, so this one is only for the local test runs.)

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
