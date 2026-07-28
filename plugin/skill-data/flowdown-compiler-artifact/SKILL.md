---
name: flowdown-compiler-artifact
description: How to write the Flowdown **Node** artifact.mjs and its manifest.json (kind=node only — the only compile kind today). Covers the manifest contract (flowName, sourceHash, smokeTape, triggerSubscriptions, bindings, entryPoint), the smoke-tape responsibilities, the flow_build tool call shape, worker-context anti-patterns, the runtime contract (rt.reason trigger/resume/direct branches, what main() must honour, smoke guards, long-loop patterns), the shared helpers in flowdown-runtime/helpers (loadFlowConfig, validateEntryPointInput, sanitiseAgentText, etc.), and the gotchas list. Load on every Node-kind compile via the flowdown-compiler-node router.
color: indigo
emoji: "🏗️"
disable-model-invocation: true
metadata:
  openclaw:
    emoji: "🏗️"
---

# Flowdown Compiler — Writing the Node artifact (manifest, smoke, runtime, gotchas)

Use `claw-code` to write `artifact.mjs` (its `exec` pattern 2).

The plan's `## REQUIRED BY COMPILER — Coverage Contract` table is the contract. Fill every row's `<file>:<line>`, function name, and `☑`. Copy the final table into `compilation-notes.md` under a `coverage:` heading before calling `flow_build`. `flow_build` rejects placeholders/unchecked rows. The coordinator's acceptance review opens every cited line and rejects placeholders (log lines, flag flips, TODOs).

## Build on primitives, not raw rt.* (v5)

The plumbing layer is shared. The plan's `## Primitives` section names which to use. Import them; do NOT reinvent inbound parsing, ask wrappers, smoke guards, state, or fanout.

```js
import { HumanConversation, AgentConversation } from "<runtime>/lib/conversation.mjs";
import { normaliseInbound, matchToConversation } from "<runtime>/lib/inbound.mjs";
import { useState } from "<runtime>/lib/state.mjs";
import { Fanout } from "<runtime>/lib/fanout.mjs";
```

Read `flowdown/runtime/js/lib/CATALOGUE.md` and the source of each primitive before writing. The primitives own: smoke-target swap, the `FLOWDOWN_TEST_MODE` short-circuit, smoke-key naming, history, idempotency ledger. You stop hand-rolling all of it.

**The routing rule is now structural.** First move on any human-written inbound:

```js
const inbound = normaliseInbound(rt);            // address bits only
const router = new AgentConversation(rt, { id: "router", agentId: "main" });
const route = await router.ask("route", `What action is the user taking?\n\n${inbound.text}`, ROUTE_SCHEMA);
// dispatch on route.kind — NEVER on inbound.text shape or a regex
```

Match a reply to a party with `matchToConversation(inbound, openConversations)` — by sender, never by parsing a ref out of text.

## Write scenarios.test.mjs (REQUIRED when the plan has a `## Scenarios` section)

Turn each plan scenario into a runner case. `flow_build` runs `scenarios.test.mjs` before smoke and rejects the build on any failure. This is the load-bearing gate — it proves the artifact does the RIGHT thing, not just that it runs.

```js
import { ScenarioRunner } from "<runtime>/lib/scenario-runner.mjs";
import { main } from "./artifact.mjs";

const runner = new ScenarioRunner({ main });

runner.scenario("operator kicks off a campaign", (t) => {
  t.feedAgent("router", "route", { kind: "start_campaign" });
  t.feedHuman("operator", "confirm_details", { outcome: "confirmed" });
  return {
    trigger: { channel: "email", senderId: "ops@example.com", text: "schedule a meeting" },
    expect: (x) => {
      x.usedLlmRouter("router");
      x.asked("operator", "confirm_details");
      x.notSent(/.*/);          // nothing sent before the operator confirms
      x.routedVia("start_campaign");
    },
  };
});

await runner.run();
```

`main` must return its route decision (`{ routeKind }` or `{ kind }`) so `x.routedVia(...)` can assert it. Run `node scenarios.test.mjs` yourself in the TDD loop; iterate the artifact until every scenario passes, THEN call `flow_build`.

## Agent selection on `rt.callAgent*`

- `agentId:"passthrough"` — text-only LLM. Classification, summarisation, prose drafting against a schema. No tools, no shell.
- `agentId:"main"` (or other tool-having agent) — required for shell commands, API calls, file reads, calendar/CRM/DB queries.

A skill body in `skills:[...]` is prompt guidance — it does not give passthrough new tools. Targeting passthrough for a skill that says "run `gog calendar list`" gets you a hallucinated answer.

## Interpreting human-written content

Route through `rt.callAgentJson`. Pass the question, the reply text, and a strong JSON schema. Don't regex or split human text in code.

## Routing inbound is interpretation

On any human-written trigger, the first move is `normaliseInbound(rt)` (address bits) then an `AgentConversation` ask with a discriminated schema of every action kind the flow handles. Dispatch on the LLM's answer. No if/else on payload fields, no regex on text. (See "Build on primitives" above — the `AgentConversation` router IS this rule, made structural.)

## Persist reply payload before the next runtime call

When `askHuman` / `awaitMatch` resumes, write the reply (or LLM-classified version) to the originating record (campaign, ticket, conversation) BEFORE the next `rt.callAgent` / `rt.notifyHuman` / `rt.send`. Otherwise downstream steps run against stale state.

## Smoke constants stay behind `isSmoke()`

Any `SMOKE`-prefixed id, default fixture, or hard-coded sample is reachable only via `if (isSmoke()) {...}`. Production paths use the real record id from state. A `campaignId: "GMS-SMOKE"` in a live `rt.callAgent` log means a SMOKE constant leaked.

## Timeouts scale with the agent

`passthrough` returns in seconds. `main` (or any tool-having agent) running real work takes longer — give those calls 180000-300000ms (3-5 min). A 30s timeout on `agentId:"main"` calls intermittently and crashes mid-resume.

## Pick the agent by the job — never hardcode `passthrough` for reasoning

`passthrough` has no system prompt and no tools: it is for trivial pass-through endpoints, NOT judgement. **Classification, routing, extraction, triage — anything where the LLM must DECIDE — must use a capable agent (`config.reasoningAgentId`, default `main`), not `passthrough`.** A hardcoded `passthrough` on a classify/route call will confidently mis-decide (e.g. tag a clear incident as "not an incident") and the flow branches wrong. Read the agent id from config so the operator can tune it; the only place `passthrough` belongs is a deliberate no-reasoning relay.

## Run the smoke tape against your artifact before `flow_build`

Drive `claw` to actually execute the artifact (`node artifact.mjs` with smoke env vars + smoke input) and inspect the post-run state file. Assert the Coverage Contract rows: operator confirmation populated the right fields; no SMOKE-prefixed id appears in production paths; agent calls didn't time out; resume continued past every ask. Fix and re-run on failure. Only call `flow_build` when the smoke runs clean.

## Each scenario must exercise its Coverage Contract row's function

For every Coverage Contract row, the smoke tape MUST include an entry that fires the scenario the row describes (e.g. operator kickoff with no campaignRef → row whose function is `runOperatorCampaign`; invitee Yes/Maybe/No reply → row whose function is `interpretReply`). When you run that smoke entry in the TDD loop above, the row's named function MUST have been called — verify via its `rt.info` log line, its state-file write, or its return value. **A scenario where the artifact returns `ok:true` without calling the row's function is a routing bug.** That is the failure mode where `runOperatorCampaign` gets defined but `handleChannelMessageTrigger` never dispatches to it; static reachability shows the function as called from `main()`, but the dispatch condition (`if (payload?.message)`) routes every real trigger to the wrong branch. The only way to catch this is per-scenario log assertion.

## Manifest

Required: `flowName`, `flowPath`, `sourceHash`, `artifact`, `smokeTape` (or `smokeRuns`). Optional: `triggerSubscriptions`, `bindings`, `entryPoint`.

```json
{
  "flowName": "refund-approval",
  "flowPath": "flows/refund-approval/FLOW.md",
  "sourceHash": "ecb3038f...",
  "artifact": { "command": "node", "args": ["artifact.mjs"], "cwd": "." },
  "triggerSubscriptions": [
    { "providerName": "zendesk-webhook-default", "eventType": "zendesk.ticket.created" }
  ],
  "smokeTape": [
    { "for": "ask_human:step=decide_refund", "payload": { "outcome": "approved", "amount": 25.00 } }
  ],
  "bindings": {
    "credentials": [{ "name": "zendesk", "bindingId": "binding_…", "consumer": "flowdown:zendesk", "purpose": "create ticket notes" }]
  },
  "entryPoint": {
    "inputSchema": {
      "type": "object",
      "properties": {
        "ticketId": { "type": "string" },
        "amount":   { "type": "number", "default": 25 },
        "reason":   { "type": "string" }
      },
      "required": ["ticketId", "reason"],
      "additionalProperties": false
    },
    "exampleCall": "Refund $25 for ticket 12345 because the duplicate charge was confirmed"
  }
}
```

### Entry Point

Emit `entryPoint` when FLOW.md has `## Entry Point` (linter parses it onto `parsedFlow.entryPoint.inputSchema`). The gateway persists this on the build row and `flow_runs_start` validates `input` against it. The artifact MUST re-validate at the top of `main()`.

If the source has both `## Trigger` and `## Entry Point`, emit BOTH `triggerSubscriptions` AND `entryPoint`.

Multi-branch coverage:

```json
"smokeRuns": [
  { "tape": [{ "for": "ask_human:step=decide_refund", "payload": { "outcome": "approved", "amount": 25 } }] },
  { "tape": [{ "for": "ask_human:step=decide_refund", "payload": { "outcome": "declined", "reason": "duplicate" } }] }
]
```

### Live-resume entries — a PROSE reply per human-ask path (required for ask flows)

The `{ for: "ask_human:...", payload: {...} }` entries above are STRUCTURED — they
script the scenario/TDD replay where the artifact reads the payload inline. They do
NOT exercise the real reply path. The build also runs a **live-resume check**: it runs
the artifact for real (it actually suspends on the ask) and resumes it through the SAME
code a live inbound takes — the dispatcher parses the human's prose against the ask
schema, then resumes. A broken suspend/resume/parse then fails the BUILD instead of a
live run.

To engage it, any flow with a human ask MUST also include at least one **prose reply**
entry — `{ "reply": "<what a person would actually type>" }` — in its `smokeTape` /
`smokeRuns`. No `for`/`payload`: the runtime matches it to the open ask and parses it
into the ask schema (e.g. a oneOf/const `{outcome}` decision) exactly as production
does. Write it the way a human replies, NOT as the structured outcome:

```json
"smokeTape": [
  { "for": "ask_human:step=decide_refund", "payload": { "outcome": "approved" } },
  { "reply": "Approved — go ahead and refund it." }
]
```

For a multi-ask flow, add a `{ "reply": "..." }` per ask and tag it with `for` (the
step or goal) so each routes to its ask:
`{ "for": "decide_refund", "reply": "Approved, refund it." }`. The trigger input comes
from `smokeInput` (or the `for:"trigger:..."` tape entry) as usual. Omitting the prose
reply means the live-resume path is untested — the check only kicks in when a reply is
present, so a flow with asks but no reply entry silently skips the strongest gate.

### Trigger subscription shapes

Channel message (see `flowdown-compiler-providers` for per-channel reference):

```json
{ "type": "event", "eventType": "channel.message", "channel": "email", "filter": { "accountId": "support" } }
```

Webhook trigger (persistent URL — `${OPENCLAW_PUBLIC_URL}/webhooks/<name>`, paired with the `webhook-triggered` reference flow template):

```json
{
  "type": "event",
  "eventType": "webhook.fired",
  "name": "github-push",
  "filter": { "name": "github-push" },
  "signingSecretRef": { "source": "vault", "provider": "easy", "id": "<item-id>" },
  "signingHeader": "x-hub-signature-256",
  "signingAlgorithm": "sha256",
  "maxBytes": 1000000
}
```

`name` is the path segment after `/webhooks/`. Two flows with the same name both fire on each delivery. `signingSecretRef` is a native vault reference with a `use` grant for `flow-webhook:<workspaceId>:<flowName>:<name>`; the gateway verifies simple HMAC without exposing the value. Provider-specific schemes need a trusted verifier. Without the reference, the URL is path-as-secret only. Legacy `signingSecretEnv` fails closed and routes through `heal-vault-migration`.

**Capability gate**: BEFORE emitting any `eventType:"webhook.fired"`, query `flow.runtime.capabilities`. If `webhooks.available === false`, refuse the compile and tell the operator to set `OPENCLAW_PUBLIC_URL` (see dev-skills/operations/SKILL.md → Public URL configuration). Otherwise the trigger row gets created but the URL is unreachable.

Cron + provider triggers: `flowdown-compiler-providers`.

## Smoke tape — the compiler's responsibilities

Full smoke contract (one-process replay, env vars, `for` ↔ `smokeKey` matching, `smokeRuns` shape) is in `flowdown-tools`. Your side:

- One tape entry per `rt.ask_*` / `rt.await` call. Missing entry → `smoke_tape_exhausted` rejects the build.
- Attach a stable `metadata.__rt.smokeKey` to each ask/await; set the tape entry's `for` to the same key. Any deterministic scheme (step name, source position, hash).
- Tape payloads must validate against the ask's schema.
- Source-level `> **Smoke:**` hints pin an outcome; otherwise pick happy-path.

## Calling `flow_build`

The worker calls `flow_build` directly (plugin tool, v4 runtime allowlist, no env-var setup). It wraps `flow.build` RPC.

`flow_build` is force-loaded for `flowdown-compiler`. If it isn't in your tool catalog, the `flow_build` tool is what you need. Don't fall back to `exec curl /tools/invoke`.

```jsonc
flow_build({
  workspaceId: "<workspace-uuid>",
  flowName: "<flow-name>",
  flowPath: "/abs/path/to/flows/<flow-name>/FLOW.md",   // ABSOLUTE
  artifact: { command: "node", args: ["artifact.mjs"], cwd: "/abs/path/to/flow-dir" },
  smokeTape: [
    { for: "ask_human:step=<step-name>", payload: { /* matches schema */ } },
  ],
  bindings: { credentials: [] },
  sourceText: "<FLOW.md content>",
  triggerSubscriptions: [ /* ... */ ],
})
```

Returns `{ build, acceptance, triggers }`.

**Always pass absolute `flowPath`.** Relative paths register zero triggers (the gateway can't re-read the source for trigger setup).

**Always pass `workspaceId` set to the workspace where FLOW.md lives** — the UUID, not a slug. Without it `resolveWorkspaceId` falls through to the system-default workspace ("Default"); the build registers there; the flow listing under the correct workspace falls back to prose-inferred declaration (typed `"webhook"` instead of `"event"`, no manifest filter). Net effect: the trigger row exists but the ingress lookup misses it and inbound POSTs 404. The compile session knows the workspace UUID via chat context — pass it explicitly.

## Worker-context anti-patterns

- **Don't hand-roll a WebSocket gateway client** for `flow.build`. Workers have no device pairing — every attempt fails (`origin not allowed` / `pairing required`). Call `flow_build` directly.
- **Don't use `flowdown rpc flow.build`** — CLI auto-discovery of `EASY_GATEWAY_URL` / `OPENCLAW_GATEWAY_TOKEN` doesn't fire from worker context.
- **Don't `tools/invoke` HTTP for `flow_runs_start` + sqlite3 write into `flow_builds`** — bypasses validation, smoke gate, trigger registration.

### Artifact imports MUST be bare specifiers — the runtime is vendored for you

```js
import { FlowdownRuntime } from "flowdown-runtime";
import { loadFlowConfig, runArtifact, setStep, smokeOverrideTarget } from "flowdown-runtime/helpers";
```

`flowdown-runtime` ships with the platform and has its own `package.json` exports
map. **You do NOT set up `node_modules/flowdown-runtime` yourself anymore.**
`flow_build` **vendors** the runtime for you: at build time it COPIES the runtime
into `<flow-dir>/node_modules/flowdown-runtime` (and records the runtime version
on the build). The copy pins the accepted build to the exact runtime it was
smoke-tested with, so a later runtime change can't silently alter a live flow —
to adopt a runtime fix you recompile, which re-vendors + re-smokes. The runner
also re-vendors automatically if the copy is ever missing.

Just write the bare-specifier imports above; `flow_build` does the rest for the
accepted build. Do NOT use absolute filesystem paths in imports (breaks
portability) — the artifact must import `flowdown-runtime` / `flowdown-runtime/<sub>`
as bare specifiers, never `/home/.../flowdown/runtime/js/lib/...`.

For the LOCAL test runs you do BEFORE `flow_build` (`node scenarios.test.mjs`
etc.), bare specifiers need `node_modules/flowdown-runtime` to exist — **copy** the
runtime **package root** (the `js/` dir with `package.json`) into place:
`cp -r "$RUNTIME" node_modules/flowdown-runtime` (see flowdown-compile-direct).
Copy, do not symlink (the platform copies for stability + Windows
symlink-privilege reasons, see vendorRuntimeIntoFlow), and copy the package root,
never `lib/` (no `package.json` → Node hunts for a non-existent `index.js` → fail).
`flow_build` then re-vendors its own pinned copy that pins the build.

### Use `smokeOverrideTarget` for smoke branching

```js
import { smokeOverrideTarget } from "flowdown-runtime/helpers";
const target = smokeOverrideTarget(rt, { kind: "operator" });
```

Returns the production target unless `input.mediatorSessionKey` is set, in which case it pins to that synthetic session — what the smoke tape replay relies on. Don't invent `isSmoke()` env checks + `smokeClassification()` shortcuts — they bypass tape replay and create two parallel paths to keep in sync.

### orchestration DB schema gotchas

- `flow_run_events` does NOT exist. Events table is `flow_events` (column `runId`).
- `flow_trigger_state` has NO `type` column. Columns: `id`, `workspaceId`, `flowName`, `flowPath`, `state`, `declaration`, `registeredAt`, `fireCount`, `lastError`. The trigger declaration is in `declaration` (JSON).

Run-key columns per table:

| Table | Key column for "this run" |
|---|---|
| `flow_runs` | `id` |
| `flow_events` | `runId` |
| `flow_run_state` | `runId` |
| `flow_run_waits` | `runId` |
| `pending_asks` | `ownerRunId` |
| `flow_builds` | `id` (build id, NOT a run id) |

### Misc

- Searches over `~/.openclaw/extensions/team-orchestration/` hit minified JS + binary assets (fonts, PNGs). Restrict to `skills/*.md` or `plugin/src/*.ts`.
- Heredoc with backticks: use single-quoted EOF (`<<'EOF'`) or write via Python — otherwise bash command-substitutes backtick content.

## Use the shared helpers

Common artifact patterns live in `flowdown-runtime/helpers`. Bug fixed in a helper fixes every flow at once.

```js
import { FlowdownRuntime } from "flowdown-runtime";
import {
  currentStep,        // read __rt.step
  interpolate,        // {placeholder} substitution
  loadFlowConfig,     // read FLOWDOWN_FLOW_CONFIG_PATH + merge over defaults
  runArtifact,        // bottom-of-file shutdown handler
  setStep,            // write __rt.step
  smokeOverrideTarget,
} from "flowdown-runtime/helpers";
```

Source: `flowdown/runtime/js/helpers.mjs`. Contract: `tests/unit/helpers.test.ts`.

## What the artifact must honour

`flowdown-tools` § "How a v4 artifact actually runs" has the trigger/resume/final invocation model and exit codes.

`rt.reason` reads `EASY_INVOCATION_REASON`:

- `"trigger"` — provider fired (cron/webhook/channel message). `rt.input` = normalised provider payload.
- `"resume"` — after `rt.await` matched. Read `rt.resumeEvent`.
- `"direct"` — agent or operator invoked via `flow_runs_start`. `rt.input` = validated entry-point input. Only fires when source declared `## Entry Point`.

### Acceptance smoke starts as `trigger`

`flow_build` starts its acceptance run with `EASY_INVOCATION_REASON=trigger`, including for a source that declares only `## Entry Point`, and sets `FLOWDOWN_ACCEPTANCE_SMOKE=1`, `FLOWDOWN_TEST_MODE=1`, and `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`. A direct-only artifact that rejects every non-direct reason therefore fails before registration.

When the live direct path needs a credential, approval, network request, or other boundary that acceptance must not open, make the first branch after `FlowdownRuntime.fromEnv()` check `FLOWDOWN_ACCEPTANCE_SMOKE === "1"`, write one deterministic success through `rt.result`, and return before branching on `rt.reason`:

```js
const rt = FlowdownRuntime.fromEnv();
if (process.env.FLOWDOWN_ACCEPTANCE_SMOKE === "1") {
  return rt.result({ data: { ok: true, smoke: true } });
}
```

This is the narrow exception to the synthetic smoke-routing warning above: it proves that the artifact loads without opening an external boundary, while scenarios and the post-build E2E prove the business path. The signal and invocation reason above are the contract; do not inspect bundled runtime code to rediscover them after a rejected build.

Trigger-only `main()`:

```js
import { FlowdownRuntime } from "flowdown-runtime";
import { runArtifact, currentStep } from "flowdown-runtime/helpers";

async function main() {
  const rt = FlowdownRuntime.fromEnv();
  if (rt.reason === "trigger") return handleTrigger(rt);

  const step = await currentStep(rt);
  switch (step) {
    case STEP.AWAITING_DECISION: return handleDecision(rt, rt.resumeEvent.event);
    default: return rt.result({ data: { ok: false, error: "unknown_resume_step", step } });
  }
}

runArtifact(main);
```

Direct-callable (source has `## Entry Point`) — validate at top, branch on `reason`:

```js
import { runArtifact, currentStep, validateEntryPointInput } from "flowdown-runtime/helpers";

const INPUT_SCHEMA = { /* embedded by compiler from parsed ## Entry Point */ };

async function main() {
  const rt = FlowdownRuntime.fromEnv();
  if (rt.reason === "direct") {
    const input = validateEntryPointInput(rt.input, INPUT_SCHEMA);
    return handleDirect(rt, input);
  }
  if (rt.reason === "trigger") return handleTrigger(rt);
  // resume:
  const step = await currentStep(rt);
  // ... dispatch
}

runArtifact(main);
```

For BOTH `## Trigger` AND `## Entry Point`, handle all three reasons. `validateEntryPointInput` applies defaults — use its return value, not the raw `rt.input`.

### Canonical runtime envelope — `rt.input` for triggers

The runtime delivers this exact shape. Hand-grown lookups guessing paths (`rt.trigger.eventType`, `rt.input.event.eventType`) silently return `undefined`. Encode these canonical paths and nothing else.

```jsonc
// rt.input when reason === "trigger"
{
  "trigger": {
    "id": "flow_trigger_<hash>",
    "type": "event",
    "reason": "natural" | "test_fire" | "replay",
    "declaration": {
      "type": "event",
      "eventType": "flow.control",    // ← canonical eventType
      "filter": { ... },
      "description": "..."
    }
  },
  "payload": { ... }                  // trigger event payload body
}
```

Canonical readers — use EXACTLY:

```js
const eventType = rt.input?.trigger?.declaration?.eventType;
const triggerPayload = rt.input?.payload ?? {};
const triggerReason = rt.input?.trigger?.reason;
```

For `channel.message`, `payload` is the channel event:

```jsonc
{
  "message": {
    "channel": "email" | "telegram" | "...",
    "accountId": "primary",
    "senderId": "<address-or-id>",
    "chatId": "<thread-id>",
    "messageType": "text",
    "text": "<body>",
    "subject": "<subject if email>",
    "ts": <epoch ms>
  },
  "contactId": "<resolved contact id, if any>",
  "contact": { ... }
}
```

`payload.contactId` is the runtime's contacts-directory match against the inbound sender. If null, the sender isn't in the directory — the flow MUST decide (operator ask to add, or reject). See `flowdown-compiler-contacts`.

For `webhook.fired`:

```jsonc
{ "webhook": { "name": "...", "method": "POST", "headers": {...}, "body": <parsed or raw>, "url": "...", "receivedAt": <epoch ms> } }
```

For `flow.control` (operator-initiated): `payload` is the entire control body — typed by the flow author. Validate against `TRIGGER_PAYLOAD_SCHEMA` like any input.

### HARD CONTRACT: strict input validation + structured exits

Treat the artifact as a state machine with a contract at every entry AND every exit. The runtime can't recover from a flow that runs on partial input and "exits paused, missing X".

**Every entry validates first, fails fast.** For each `rt.reason`, validate `rt.input` against a declared schema at the top of `main()`. Missing required fields → exit cleanly with a structured failure result + non-zero exit code.

**Envelope vs business state.** The trigger validator MUST check only what the channel adapter guarantees (`payload.message.channel`, `accountId`, `senderId`, `messageType`, and text-or-rawText for `channel.message`). It MUST NOT require business state — campaign refs, conversation ids, ticket numbers. Those are derived AFTER the trigger fires by looking up flow state. A trigger validator requiring `payload.campaignRef` rejects the inbound that's supposed to START the campaign — wrong layer.

Two layers:
1. **Trigger validator** (entry): envelope only.
2. **Business-state branching** (`handleTrigger`): parse inbound, look up against flow state, branch into "start campaign" / "reply on existing" / "unmatched, ask operator". No validator rejection — branching.

```js
async function main() {
  const rt = FlowdownRuntime.fromEnv();

  if (rt.reason === "direct") {
    const input = validateEntryPointInput(rt.input, INPUT_SCHEMA);
    return handleDirect(rt, input);
  }

  if (rt.reason === "trigger") {
    const payload = rt.input?.payload ?? {};
    const check = validateAgainstSchema(payload, TRIGGER_PAYLOAD_SCHEMA);
    if (!check.ok) {
      await rt.error("missing required trigger payload fields", { code: "missing_input", missing: check.missing });
      await rt.result({ data: { ok: false, code: "missing_input", missing: check.missing } });
      process.exit(1);
    }
    return handleTrigger(rt, payload);
  }

  if (rt.reason === "resume") return handleResume(rt);
}
```

**Every exit is structured.** Exactly one of:

| Terminal shape | When | Result payload |
|---|---|---|
| **Success** | Business outcome produced. | `rt.result({data: {ok: true, ...}}); exit 0` |
| **Can't start** | Required input missing. | `rt.result({data: {ok: false, code: "missing_input", missing: [...]}}); exit 1` |
| **Blocked** | External dep unavailable / business rule failed. | `rt.result({data: {ok: false, code: "blocked", reason: "..."}}); exit 1` |
| **Crashed** | Unhandled exception. | Runtime auto-finishes with `artifact_failed`. Don't swallow. |
| **Suspended** | `rt.ask_*` / `rt.await` paused. | Not an exit; runtime resumes on match. |

**Forbidden:**

- `rt.result({data: {ok: true, paused: true, missing: [...]}})` — "I gave up but I'm calling it success." Use `{ok: false, code: "missing_input", missing: [...]}` + non-zero exit.
- Running business logic then asking mid-flow for fields that should have been on the trigger payload. If "required to start", validate at entry.
- Catching an exception and returning `{ok: true}` — lying. Recover and continue, or surface the error structurally.

The calling agent sees only `{flow_run.status, flow_run.output}`. Structured `{ok: false, code: "missing_input", missing}` → *"Couldn't start: I need X, Y, Z."* Loose `{ok: true, paused: true}` → silence (caller thinks it succeeded).

**Full logging at every transition.** `rt.info` / `rt.error` at each step, around every `ask_*` / `await`, on every validation pass/fail.

### Guard intermediate runtime-call args; never leak raw errors to humans

Entry validation is not enough. A runtime call that requires an id or target
THROWS when handed an empty one — `rt.contacts.get(id)` runs
`requiredString(id, "id")` and throws `"id is required"` if `id` is undefined.
That throw crashes the invocation, and a catch-all that emails the operator
`err.message` then sends them a cryptic `"id is required"` with no context. This
has reached a real operator inbox.

Two rules:

1. **Validate every value you pass to a runtime call that requires it.** Before
   `rt.contacts.get(id)`, an ask `target: {kind:"contact", id}`, or any call
   needing an id/ref, check the value is present and branch to a structured
   `blocked` / `missing_input` result if not. The SDK's fail-fast throw is a
   backstop, not your control flow.
2. **An error handler must not put a raw error string on a human surface.** Log
   the raw error with `rt.error` (operators read run events, not crash emails),
   return a structured result, and exit. If you must notify a human on failure,
   send a generic, actionable line — never `err.message` or stack text. An
   operator receiving `"stopped external sends: id is required"` is this rule
   being broken.

### Smoke guards on YOUR direct calls

`rt.notify_*` and mediator-bound `rt.ask_*` already dry-run under `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`. Direct npm calls (Stripe, IMAP, raw `fetch`, file writes outside `FLOWDOWN_APP_DATA_DIR`) are NOT — guard them:

```javascript
const SMOKE = process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1";
if (!SMOKE) await stripe.charges.create({ ... });
```

### Long loops INSIDE one invocation

For batch work in one process (no ask, no suspension): `rt.heartbeat` periodically, honour `stopRequested === true`. Use `rt.progress` for visibility, `rt.status` at phase boundaries.

For work that should yield between items (better crash-resumability): suspend on a self-rearming timer.

```javascript
return rt.await({ match: { kind: "timer", at: nowPlusMs(1000) } });
```

Resume on next tick, process next chunk, suspend or finish. Reference: the `batch-report` reference flow.

## Gotchas this system has actually hit

### Things every artifact must do

1. **Three-branch resume dispatch.** Every `ask_*` produces one of `ask.completed | ask.timeout | ask.failed`. Handle all three — happy-path-only crashes on timeouts/validation failures.

2. **`target: {kind: "operator"}` in production.** Runtime resolves via contacts directory + urgency. Hard-coded sessionKeys are smoke-only. `kind:"session"` without the smoke-override pattern is a smell.

3. **Pass `greeting:` on every `ask_human`.** Runtime sends the greeting on the resolved channel BEFORE suspending so the operator gets pinged. Suppressed for `target.kind:"session"`. Default to a sensible greeting derived from the goal:
   ```js
   greeting: `Quick approval needed — ${summary}.`
   ```

4. **`ask_human({target:{kind:"operator"}})` REQUIRES the smoke override AND a smoke input `mediatorSessionKey`.** Without both, smoke can't resolve the operator destination — the ask returns without `correlationId`, the next `rt.await({match:{kind:"correlation", id: undefined}})` fails. Most-bitten smoke failure.

   **(a)** Wrap target with `smokeOverrideTarget`:
   ```js
   import { smokeOverrideTarget } from "flowdown-runtime/helpers";
   const target = smokeOverrideTarget(rt, { kind: "operator" });
   const ask = await rt.ask_human({ target, goal, schema, greeting });
   ```

   **(b)** Smoke tape's run input MUST include `mediatorSessionKey` (at the run level, NOT per-tape payload):
   ```jsonc
   {
     "smokeRuns": [{
       "input": { "mediatorSessionKey": "smoke:<flow-name>" },
       "tape": [{ "for": "ask_human:step=decide", "payload": { "outcome": "approved" } }]
     }]
   }
   ```

5. **Schemas mandatory on `ask_*`.** For `ask_human`, schema is recorded with the pending ask; the artifact reads verbatim reply text + envelope on resume and decides enforcement (or calls `rt.callAgentJson` to parse free-text). For `ask_agent`/`call_agent*`, runtime validates the agent's reply (retry 2x) before returning. Free-text → `{type: "string"}`; multi-outcome → `oneOf` discriminated by a `const` outcome field. Derive from FLOW.md outcome clauses — every variant the source mentions appears in the schema.

6. **Checkpoint `__rt.step` before suspending.** `__rt.*` is the compiler's private state-machine namespace. Resume handler reads `__rt.step` to dispatch — if you don't write before `rt.await`, resume lands in default and looks broken.

7. **Idempotent action paths.** At-least-once delivery means the artifact can be re-spawned for the same resume event. Action paths (issue refund, send email, mark fulfilled) must be safe to replay — guard with state checks or external dedup keys.

### Things you'll be tempted to do but shouldn't

8. **Guard `rt.notify_human` against smoke even though docs say it auto-dryruns.** Auto-dryrun works only when the runtime can resolve the target. For `kind:"operator"` in a smoke workspace with no contacts entry, `notify_human` returns an error and the trigger handler crashes before reaching `ask_human`. Always guard:
   ```js
   const SMOKE = process.env.FLOWDOWN_ACCEPTANCE_SMOKE === "1"
              || process.env.FLOWDOWN_TEST_MODE === "1"
              || process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1";
   if (!SMOKE) {
     await rt.notify_human({ target: { kind: "operator" }, message, urgency });
   } else {
     await rt.log("info", "skipped notify_human in smoke", { target: "operator" });
   }
   ```

9. **Calling an LLM from inside a flow.** Four verbs:
   - `rt.callAgentJson({agentId, prompt, schema, timeoutMs})` — synchronous, validated JSON. Decide/classify/extract inside one wake.
   - `rt.callAgentText(prompt, opts?)` — synchronous text.
   - `rt.callAgent(opts)` — synchronous, lower-level (sets `responseFormat` etc.).
   - `rt.askAgent({agentId, prompt, schema, hardTimeoutMs})` — fire-and-forget, returns `{correlationId}`; reply arrives as `ask.completed`. Pair with `rt.awaitMatch({match: {kind: "correlation", id}})` to suspend.

   Agent reply validated against schema (with retry). For human replies (channel-based, no LLM), use `rt.askHuman`.

10. **Don't pull tools into the catalog from artifacts.** That is an LLM-only affordance; risks auto-bump deadlock (artifacts that tried have hit 100+ yield loops). Artifacts needing tool execution use `flow.runtime.tools.call` directly via CLI/RPC.

11. **Don't pass `value: undefined` to `rt.state.set`.** Gateway validator throws "value is required" because `JSON.stringify` drops the field. Pass `null` or skip the call.

12. **Don't poll. Use `rt.await` with a timer matcher.** "Wait 5 min then check" is `rt.await({match: {kind:"timer", at: nowPlusMs(5*60_000)}, timeoutMs: ...})`, not `setTimeout`. The dispatcher's sweep handles it.

13. **`rt.callAgentText` output reaching a human MUST be sanitised, and skills MUST be passed via the `skills` option** — not a hand-rolled `skills_load` directive in the prompt. Right:

    ```js
    const response = await rt.callAgentText(prompt, {
      agentId, timeoutMs,
      skills: config.skills,           // gateway resolves + prepends
      metadata: { step, skills: config.skills ?? [] },
    });
    const clean = sanitiseAgentText(response.text ?? "");
    ```

    Wrong: prepending an instruction telling the bound LLM to call `skills_load` itself — models echo it back as literal text into customer-facing surfaces (`<skills_load names="..." />` in posted replies). Also wrong: inlining skill body into a hand-rolled prompt template — drifts on the next skill edit. The `skills` option resolves the body fresh on every call.

    Full pattern: `flowdown-compiler-credentials` §§ 2-6. Pure programmatic consumers (`callAgentJson` with schema validation) don't need `sanitiseAgentText` but SHOULD still pass `skills` if the call benefits from guidance.
