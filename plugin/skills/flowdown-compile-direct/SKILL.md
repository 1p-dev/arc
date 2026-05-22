---
name: flowdown-compile-direct
description: "Compile a Flowdown FLOW.md into a v5 Node artifact by writing the code YOURSELF (the worker agent), in small reviewable chunks with your own write/edit + bash tools, then registering it with the flow_build tool. Use this instead of driving claw-code: claw produces correct code but its exit/handoff is unreliable (it hangs without exiting, so the build never registers), whereas you have write/edit/bash + flow_build + can load skills, and the flow_build gates still catch errors. Load when compiling any flow whose target is node."
color: indigo
emoji: "✍️"
disable-model-invocation: true
---

# Flowdown Compiler — direct (you write the artifact)

You compile the flow by writing the artifact yourself and registering it
with `flow_build`. Do NOT spawn claw-code: it gives correct code but its
process exit → coordinator → `flow_build` handoff is flaky (it hangs alive
without exiting, so the build never registers — observed 3/3). You have
`write`/`edit`/`bash` and the `flow_build` tool in one reliable context,
you can load skills, and the build gates (coverage, reachability,
primitive-usage, scenarios, smoke) still reject a wrong artifact.

## Procedure

### 1. Read the spec + the reference (BLOCKING)
- `plan.md` — the spec; implement exactly this.
- the closest **reference flow** under `<runtime>/lib/examples/<ref>/` —
  read EVERY file; it is the shape you copy. Pick it from
  `<runtime>/lib/CATALOGUE.md`'s shape→reference table.
- `FLOW.md` — the source.

Resolve `<runtime>`: `find / -path '*/flowdown/runtime/js/lib/CATALOGUE.md' 2>/dev/null | head -1`.

### 2. Copy the reference as the skeleton
`cp` the reference's files into the flow dir, then adapt. Keep the
**multi-file split** — never a monolith, never a shim that re-exports one
big module:
- `artifact.mjs` — orchestration / wake-loop ONLY (dispatch on `rt.reason`, primitive wiring)
- `business-logic.mjs` — pure rules (validate / format / decide), no `rt`, no IO
- one module per external IO surface (e.g. `tickets-api.mjs`)
- `business-logic.test.mjs` — unit tests for the pure rules
- `scenarios.test.mjs` — drive the artifact through the primitive test hooks

### 3. Adapt in chunks (edit, not one giant write)
Change one concern at a time, re-reading as you go: schemas → `defaultConfig`
(every operator-tunable knob, incl. subject templates) → business-logic
rules → the artifact orchestration → `manifest.json` (triggerSubscriptions +
smokeRuns/smokeTape) → `bindings.*`.

### 4. Hard rules (the gotchas that cost hours)
- **Email goes through `HumanConversation.send`/`.ask` ONLY.** Never
  `rt.send({channel:"email"})` — that is the raw WebSocket transport and it
  SILENTLY DROPS the message. Never hand-roll an SMTP module.
- **Every outbound email sets a subject** — conversation-level or per-call;
  `Re: <original>` for replies (remember the inbound subject on state). An
  empty subject is a bug.
- **Timer awaits: `match.at` is an ISO string**, not a number —
  `at: new Date(Date.now() + ms).toISOString()`. A number gives
  `match.at is required (string)` at runtime.
- **Classification calls get a clear natural-language instruction AND a
  strict result schema** — the output crosses into JSON as programmatic
  input; don't just pass categories.
- **Route on meaning** via `normaliseInbound` + an `AgentConversation`
  router — never regex on the text.

### 5. Test — but know what tests can't see
Run `node business-logic.test.mjs` AND `node scenarios.test.mjs`; fix until
both pass with zero failures. BUT scenarios run in test mode: they mock
`awaitMatch` / `callAgentJson`, so they CANNOT catch real-runtime bugs —
response-shape mismatches, `match.at` type, a dropped `rt.send`. Green
scenarios are necessary, not sufficient. The real E2E (step 7) is where
those surface.

### 6. Register with `flow_build`
Call the **`flow_build` tool** (the only build-registration path that does
not depend on a subprocess exiting): `workspaceId`, `flowName`, absolute
`flowPath`, `artifact {command:"node", args:["artifact.mjs"], cwd:<flow-dir>}`,
and `triggerSubscriptions` + `smokeRuns`/`smokeTape` from the manifest.
Built = saved + triggers registered. Rejected → read the gate error, fix,
re-run.

### 7. E2E the real artifact
Fire the real trigger (channel.message via `flowdown.triggers.testFire`,
webhook HTTP POST, or a cron inline run) and confirm the run does what the
FLOW.md says: routes, reaches the ask/await, sends email WITH a subject,
suspends cleanly (`artifact_yielded code:0`). This is the only step that
proves the live path — do not skip it.

## Don't
- Don't drive claw-code for the artifact — its exit handoff is unreliable.
- Don't write a monolith or a shim+module — keep the reference's separation.
- Don't treat green scenarios as proof — only a real E2E confirms the runtime.
- Don't put secrets in config/bindings; credentials come from
  `<NAME>_CREDENTIALS_PATH` files (see `flowdown-compiler-credentials`).
