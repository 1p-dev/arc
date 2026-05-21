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

Use `claw-code` to write `artifact.mjs`. Load that skill first; follow its `exec` pattern 2 invocation.

The plan's `## REQUIRED BY COMPILER — Coverage Contract` table is the contract. Fill every row's `<file>:<line>`, function name, and `☑` box. Copy the final table into `compilation-notes.md` under a `coverage:` heading before calling `flow_build`. `flow_build` rejects on placeholder cells or unchecked boxes. The coordinator's acceptance review opens every cited line and rejects placeholders (log lines, flag flips, TODOs) per row.

## Agent selection on `rt.callAgent*`

- `agentId:"passthrough"` — text-only LLM. Use for classification, summarisation, prose drafting against a schema. No tools, no shell.
- `agentId:"main"` (or another agent that has shell/MCP tools) — required when the skill body asks for actual work: shell commands, API calls, file reads, calendar/CRM/DB queries.

A skill body in `skills:[...]` is guidance injected into the prompt — it does not give passthrough new tools. If the skill says "run `gog calendar list ...`" and you target passthrough, the result is a hallucinated answer.

## Interpreting human-written content

Route through `rt.callAgentJson`. Pass the question the user was answering, the reply text, and a strong JSON schema for the return. Don't regex or split human text in code.

## Persist reply payload before the next runtime call

When an `askHuman` / `awaitMatch` resumes, the reply payload (or LLM-classified version of it) MUST be written to the originating record (campaign, ticket, conversation — whatever the flow tracks) before the next `rt.callAgent` / `rt.notifyHuman` / `rt.send`. Otherwise downstream steps run against stale state and the operator's answer is lost.

## Smoke constants stay behind `isSmoke()`

Any `SMOKE`-prefixed id, default fixture, or hard-coded sample value is reachable only via `if (isSmoke()) {...}`. Production code paths use the real record id from state. A `campaignId: "GMS-SMOKE"` showing up in a live `rt.callAgent` log means a SMOKE constant leaked — the artifact loaded the wrong record.

## Timeouts scale with the agent

`agentId: "passthrough"` calls return in seconds. `agentId: "main"` (or any tool-having agent) running a skill that does real work (calendar query, API call, shell command) takes longer — give those calls 180000-300000ms (3-5 min). A 30s timeout on `agentId:"main"` calls will fail intermittently and crash the artifact mid-resume.

## Run the smoke tape against your artifact before `flow_build`

Drive `claw` to actually execute the artifact (`node artifact.mjs` with the smoke env vars + smoke input) and inspect the post-run state file. Assert the fields the Coverage Contract rows imply: the operator's confirmation populated `title` / `invitees` / `requiredInvitees`; no SMOKE-prefixed id appears in production code paths; agent calls returned without timing out; resume continued past every ask. If any assertion fails, claw fixes the code and re-runs. Only call `flow_build` when the smoke runs end-to-end and the state looks correct. Coverage Contract proves shape; running the smoke proves behaviour.

The meat of writing the `.mjs` for **Node-kind** flows (the only
compile kind today; future kinds — Python, n8n, etc. — will own
sibling skills like `flowdown-compiler-python-artifact`). Manifest
shape + smoke tape + runtime contract + the worker-context
anti-patterns that have actually burned compile sessions + the
gotchas the templates implement for you. Loaded by the
`flowdown-compiler-node` router on every Node compile.

## Manifest

Required: `flowName`, `flowPath`, `sourceHash`, `artifact`, `smokeTape`
(or `smokeRuns`). Optional: `triggerSubscriptions`, `bindings`,
`entryPoint`.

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
    {
      "for":     "ask_human:step=decide_refund",
      "payload": { "outcome": "approved", "amount": 25.00 }
    }
  ],
  "bindings": {
    "credentials": [{ "envVar": "ZENDESK_CREDENTIALS_PATH", "name": "zendesk" }]
  },
  "entryPoint": {
    "inputSchema": {
      "type": "object",
      "properties": {
        "ticketId":   { "type": "string", "description": "Zendesk ticket id" },
        "amount":     { "type": "number", "description": "Refund amount", "default": 25 },
        "reason":     { "type": "string", "description": "Why we're refunding" }
      },
      "required": ["ticketId", "reason"],
      "additionalProperties": false
    },
    "exampleCall": "Refund $25 for ticket 12345 because the duplicate charge was confirmed"
  }
}
```

### Entry Point (direct-invocation manifest field)

Emit `entryPoint` when the source FLOW.md has a `## Entry Point`
section (parsed by the linter into a JSON Schema, available on
`parsedFlow.entryPoint.inputSchema`). The gateway persists this
schema on the build row; `flow_runs_start` validates `input`
against it before spawning. The artifact MUST re-validate at the
top of `main()` (see "Runtime contract" below).

If the source has both `## Trigger` and `## Entry Point`, emit
BOTH `triggerSubscriptions` AND `entryPoint` — the artifact handles
both invocation reasons.

For multi-branch coverage (e.g. testing the approve path AND the
decline path separately):

```json
"smokeRuns": [
  { "tape": [{ "for": "ask_human:step=decide_refund", "payload": { "outcome": "approved", "amount": 25 } }] },
  { "tape": [{ "for": "ask_human:step=decide_refund", "payload": { "outcome": "declined", "reason": "duplicate" } }] }
]
```

The platform plays each tape in turn for acceptance.

### Trigger subscription shapes

The `triggerSubscriptions` array carries one row per inbound source the flow listens to. The shape that ends up in the manifest depends on what kind of trigger the FLOW.md `## Trigger` section described.

**Channel message** (covered by the per-channel reference docs — see `flowdown-compiler-providers`):

```json
{
  "type": "event",
  "eventType": "channel.message",
  "channel": "email",
  "filter": { "accountId": "support" }
}
```

**Webhook trigger** (persistent URL that starts a new flow run on every POST). Use this when FLOW.md says "Run when GitHub pushes to my deploy branch" / "Whenever Stripe Connect sends an account.updated event" / etc. The path is `${OPENCLAW_PUBLIC_URL}/webhooks/<name>`. Pair with the `webhook-triggered.mjs` template:

```json
{
  "type": "event",
  "eventType": "webhook.fired",
  "name": "github-push",
  "filter": { "name": "github-push" },
  "signingSecretEnv": "GITHUB_WEBHOOK_SECRET",
  "signingHeader": "x-hub-signature-256",
  "signingAlgorithm": "sha256",
  "maxBytes": 1000000
}
```

The `name` is the path segment after `/webhooks/`. Two flows registering the same name both fire on each delivery; that's intentional (parallel handlers). HMAC verification at the gateway is optional — when `signingSecretEnv` is set, a request must carry a matching signature in `signingHeader` (default `x-webhook-signature`, common alternatives `x-hub-signature-256` for GitHub) computed as `${signingAlgorithm}(secret, body)`. Provider-specific signing schemes (Stripe's prefix-and-timestamp form, etc.) still need verification IN the artifact — the gateway only does plain HMAC. Without `signingSecretEnv`, the URL is path-as-secret only; safe for fully internal services, NOT for anything you'd hand to a public service.

**Capability gate**: BEFORE emitting any `eventType:"webhook.fired"` subscription, query `flow.runtime.capabilities`. If `webhooks.available === false`, refuse the compile and tell the operator to set `OPENCLAW_PUBLIC_URL` (see `OPERATIONS.md` → Public URL configuration). Without it, the trigger row gets created but the URL is unreachable so it's a silent broken state.

**Cron** + provider triggers: see `flowdown-compiler-providers` for per-channel reference docs.

## Smoke tape — the compiler's responsibilities

Full smoke contract (one-process replay, env vars, `for` ↔ `smokeKey`
matching, `smokeRuns` shape) lives in `flowdown-tools`. Your
side of the contract:

- **Emit at least one tape entry per `rt.ask_*` / `rt.await` call.** A
  missing entry causes `smoke_tape_exhausted` and the build is
  rejected.
- **Attach a stable `metadata.__rt.smokeKey` to each ask / await call**
  in the artifact, and set the tape entry's `for` field to the same
  value. Pick a deterministic scheme — step name
  (`"ask_human:step=decide_refund"`), source position, hash — as long
  as the keys match on both sides.
- **Tape payloads must validate against the ask's schema.** Happy-path
  payload for the default tape; multi-branch coverage via
  `smokeRuns: [{tape:[...]}, {tape:[...]}]`.
- **Source-level `> **Smoke:**` hints in FLOW.md pin a specific
  outcome.** Otherwise pick the happy-path branch.

## Calling `flow_build`

The worker calls `flow_build` directly. It's a plugin tool wired into
the v4 runtime allowlist, so it's there by default with no env-var
setup, no WebSocket dance, no sqlite3 hackery. Body shape matches the
underlying `flow.build` RPC; the tool just wraps it.

**`flow_build` is force-loaded for the flowdown-compiler agent — but
if it isn't in your tool catalog yet, run
`tools_load({names: ["flow_build"]})` first to attach the schema.
Don't fall back to `exec curl /tools/invoke`; that's the slow path
the tool exists to replace.**

```jsonc
flow_build({
  workspaceId: "<workspace-uuid>",
  flowName: "<flow-name>",
  flowPath: "/abs/path/to/flows/<flow-name>/FLOW.md",   // ABSOLUTE — see below
  artifact: { command: "node", args: ["artifact.mjs"], cwd: "/abs/path/to/flow-dir" },
  smokeTape: [
    { for: "ask_human:step=<step-name>", payload: { /* matches the ask's schema */ } },
    // ... one entry per ask_*/await call in the artifact
  ],
  bindings: { credentials: [] },          // optional
  sourceText: "<FLOW.md content>",        // optional, audit-only
  triggerSubscriptions: [ /* ... */ ],    // optional, registered atomically on accept
})
```

Returns `{ build, acceptance, triggers }` — `build.id` is the
accepted build id, `acceptance.status === "passed"` means smoke ran
clean, `triggers.registered` is the count of subscriptions wired up.

**Always pass an absolute `flowPath`.** Relative paths cause empty
trigger registration because the gateway can't re-read the source
during trigger setup. Observed regression: relative path → zero
triggers, manual rebuild with absolute path → triggers register.

**Always pass `workspaceId` set to the workspace where the FLOW.md
actually lives** — the UUID, not a slug, and not omitted. Without it,
`resolveWorkspaceId` falls through to the system-default workspace
("Default", a different UUID from "main"); the build registers
under that workspace; the flow listing finds the FLOW.md under the
correct workspace, sees no build with the matching `workspaceId`,
and falls back to the prose-inferred trigger declaration (typed as
`"webhook"` instead of `"event"`, missing the manifest-side filter).
Net result: the trigger row exists in `flow_trigger_state` but the
ingress lookup misses it and inbound POSTs return 404. The compile
session always knows the operator's workspace UUID via the chat
context — pass it explicitly.

## Worker-context anti-patterns

The patterns below are easy to slip into and waste worker time.
Skip them.

### Don't hand-roll a WebSocket gateway client

Reinventing `/tmp/easy-rpc.mjs` or `/tmp/gateway-rpc.mjs` to call
`flow.build` directly does not work. Worker subagents don't have
device pairing; every attempt fails with `origin not allowed` /
`Tool not available` / `pairing required`. Call `flow_build`
directly — it's the plugin tool that exists to avoid this.

### Don't use `flowdown rpc flow.build`

The CLI's auto-discovery of `EASY_GATEWAY_URL` +
`OPENCLAW_GATEWAY_TOKEN` doesn't fire from worker context. Even
after manually setting both, the call fails for unrelated handshake
reasons. Use `flow_build` directly.

### Don't `tools/invoke` HTTP for `flow_runs_start` + sqlite3 write into `flow_builds`

That bypasses validation, smoke gate, and trigger registration. The
build row appears but it's not actually a smoke-validated build.

### Artifact imports MUST be bare specifiers — symlink the runtime dir

Generated `artifact.mjs` files import the SDK + helpers via bare
specifiers:

```js
import { FlowdownRuntime } from "flowdown-runtime";
import { loadFlowConfig, runArtifact, setStep, smokeOverrideTarget }
  from "flowdown-runtime/helpers";
```

The `flowdown-runtime` package isn't installed via npm — the runtime
ships with the platform under `~/.openclaw/extensions/team-orchestration/flowdown/runtime/js/`.
That directory carries its own `package.json` with an `exports` map
(`.` → `flowdown-runtime.mjs`, `./helpers` → `helpers.mjs`), so a
plain symlink into the flow's `node_modules` is enough to make the
bare imports resolve:

```bash
FLOW_DIR=/home/operator/.openclaw/workspaces/main/flows/<name>
RUNTIME_DIR=/home/operator/.openclaw/extensions/team-orchestration/flowdown/runtime/js
mkdir -p "$FLOW_DIR/node_modules"
ln -snf "$RUNTIME_DIR" "$FLOW_DIR/node_modules/flowdown-runtime"
```

Verify by running `node --input-type=module -e "import('flowdown-runtime')"`
from `$FLOW_DIR` — should resolve without error.

**Do NOT fall back to absolute filesystem paths** like
`/home/.../flowdown-runtime.mjs` in the import statement — that
breaks portability and ties the build to one machine.

**Do NOT hand-craft a wrapper `node_modules/flowdown-runtime/`
directory with its own package.json + symlinked .mjs files.** The
runtime's own package.json + a single dir-symlink is all you need.
If a previous worker created such a wrapper, delete it before
re-symlinking:

```bash
rm -rf "$FLOW_DIR/node_modules/flowdown-runtime"
ln -snf "$RUNTIME_DIR" "$FLOW_DIR/node_modules/flowdown-runtime"
```

### Use `smokeOverrideTarget` for smoke branching, don't invent your own

If your artifact needs different behaviour under
`FLOWDOWN_ACCEPTANCE_SMOKE=1`, use `smokeOverrideTarget(rt,
productionTarget)` from `flowdown-runtime/helpers`. It returns the
production target unless `input.mediatorSessionKey` is set, in which
case it pins to that synthetic session — which is exactly what the
smoke tape replay relies on.

**Don't** invent `isSmoke()` env checks + `smokeClassification()`
shortcuts that bypass the ask altogether. Two problems with the
shortcut path:
- The smoke tape entry never gets matched (the helper uses tape
  replay; your env-check skips it entirely).
- Your artifact ends up with two parallel paths (smoke shortcut +
  production await→resume) that have to be kept in sync forever.

### Don't probe the orchestration DB schema by guessing column names

Two tables that look obvious but aren't:
- **`flow_run_events` does NOT exist.** The events table for a flow
  run is `flow_events` (column `runId`, not `flow_run_id`).
- **`flow_trigger_state` exists but DOES NOT have a `type` column.**
  It stores state fields (`id`, `workspaceId`, `flowName`,
  `flowPath`, `state`, `declaration`, `registeredAt`, `fireCount`,
  `lastError`). The full trigger declaration is in `declaration`
  (JSON), not in a `type` column.

Each `flow_*` table uses a different key column for "this run":

| Table | Key column for the run |
|---|---|
| `flow_runs` | `id` |
| `flow_events` | `runId` |
| `flow_run_state` | `runId` |
| `flow_run_waits` | `runId` |
| `pending_asks` | `ownerRunId` |
| `flow_builds` | `id` (build id, NOT a run id) |

A generic "WHERE runId OR id OR ownerRunId" query across multiple
tables fails on whichever table doesn't have the column. Run
`.schema <table>` for each table you intend to query before writing
the SQL.

### Don't `find | xargs grep` over `dist/` or binary assets

Searching the team-orchestration extension dir or any bundled-JS
location for an answer (`flow.build` definitions, etc.) hits
minified output + binary assets (TTF fonts, PNGs). The grep dumps
binary noise into the trace. Restrict to source dirs:

```bash
find ~/.openclaw/extensions/team-orchestration/skills -name "*.md" -print | xargs grep -l ...
find plugin/src -name "*.ts" -print | xargs grep -l ...
```

### Heredoc + content with backticks blows up bash

Writing artifact.mjs via:

```bash
cat > artifact.mjs <<EOF
... `bindings.json` ...
EOF
```

…will command-substitute `bindings.json` before the file gets written.
Use single-quoted EOF:

```bash
cat > artifact.mjs <<'EOF'
... `bindings.json` ...
EOF
```

…or generate via Python:

```bash
python3 -c "from pathlib import Path; Path('artifact.mjs').write_text('''...''')"
```

## Use the shared helpers — don't copy-paste

Common artifact patterns live in `flowdown-runtime/helpers`. Use them.
Don't reimplement `loadFlowConfig`, smoke-override targets, `__rt.step`
reads/writes, or the `main().catch(...)` shutdown block — the helpers
ARE the canonical implementations. A bug fixed in a helper fixes
every flow at once; a bug copy-pasted across 7 templates has to be
patched 7 times.

```js
import { FlowdownRuntime } from "flowdown-runtime";
import {
  currentStep,        // read __rt.step
  interpolate,        // {placeholder} substitution in goal/greeting templates
  loadFlowConfig,     // read FLOWDOWN_FLOW_CONFIG_PATH + merge over defaults
  runArtifact,        // bottom-of-file shutdown handler — call with main
  setStep,            // write __rt.step
  smokeOverrideTarget,// production target unless input.mediatorSessionKey is set
} from "flowdown-runtime/helpers";
```

See `flowdown/runtime/js/helpers.mjs` for the source +
`tests/unit/helpers.test.ts` for the contract. Six helpers cover all
the boilerplate the v4 templates used to duplicate. If you find yourself
writing one of those patterns from scratch in a new template or compiled
flow, reach for the helper instead.

## What the artifact must honour

`flowdown-tools` § "How a v4 artifact actually runs" describes the
trigger/resume/final invocation model and exit-code semantics —
read it once.

`rt.reason` reads `EASY_INVOCATION_REASON` and is one of three values:

- `"trigger"` — external provider fired the flow (cron / webhook /
  channel message). `rt.input` is the normalised provider payload.
- `"resume"` — subsequent invocation after `rt.await` matched. Read
  `rt.resumeEvent` for the matched event.
- `"direct"` — agent or operator started the run via
  `flow_runs_start`. `rt.input` is the validated entry-point input.
  Only fires when the source FLOW.md declared `## Entry Point` —
  `flow_runs_start` refuses with `not_direct_callable` otherwise,
  so the artifact never sees `"direct"` without a schema.

The shape of `main()` for a trigger-only flow:

```js
import { FlowdownRuntime } from "flowdown-runtime";
import { runArtifact, currentStep, setStep } from "flowdown-runtime/helpers";

async function main() {
  const rt = FlowdownRuntime.fromEnv();

  if (rt.reason === "trigger") return handleTrigger(rt);

  // reason === "resume"
  const step = await currentStep(rt);
  switch (step) {
    case STEP.AWAITING_DECISION:
      return handleDecision(rt, rt.resumeEvent.event);
    default:
      return rt.result({ data: { ok: false, error: "unknown_resume_step", step } });
  }
}

runArtifact(main);
```

For a direct-callable flow (source has `## Entry Point`), validate
input at the top of `main()` and branch on `reason`:

```js
import { FlowdownRuntime } from "flowdown-runtime";
import { runArtifact, currentStep, validateEntryPointInput } from "flowdown-runtime/helpers";

// Embedded by the compiler from the source's parsed ## Entry Point.
const INPUT_SCHEMA = {
  type: "object",
  properties: {
    meetingTitle: { type: "string" },
    durationMins: { type: "number", default: 60 },
    invitees:     { type: "array" },
  },
  required: ["meetingTitle", "invitees"],
  additionalProperties: false,
};

async function main() {
  const rt = FlowdownRuntime.fromEnv();

  if (rt.reason === "direct") {
    const input = validateEntryPointInput(rt.input, INPUT_SCHEMA);
    return handleDirect(rt, input);
  }
  if (rt.reason === "trigger") return handleTrigger(rt);

  // reason === "resume"
  const step = await currentStep(rt);
  // ... resume dispatch
}

runArtifact(main);
```

For a flow with BOTH `## Trigger` AND `## Entry Point`, handle all
three reasons. Direct starts the campaign; trigger handles inbound
events; resume continues after awaits. `validateEntryPointInput`
applies defaults from the schema for any optional fields the caller
omitted — use its return value, not the raw `rt.input`.

### Canonical runtime envelope — what `rt.input` looks like for a trigger

This is the actual shape the runtime delivers to `rt.input` when
`rt.reason === "trigger"`. Hand-grown lookups guessing the path
(`rt.trigger.eventType`, `rt.input.event.eventType`, etc.) silently
miss because the canonical location is fixed and shallower lookups
return `undefined`. Encode the canonical paths in the artifact and
nothing else.

```jsonc
// rt.input when reason === "trigger"
{
  "trigger": {
    "id": "flow_trigger_<hash>",
    "type": "event",                  // matches subscription kind
    "reason": "natural" | "test_fire" | "replay",
    "declaration": {
      "type": "event",
      "eventType": "flow.control",    // ← THIS is the canonical eventType
      "filter": { ... },              // the subscription's filter clause
      "description": "..."
    }
  },
  "payload": { ... }                  // the trigger event's payload body
}
```

The canonical readers — use these EXACTLY, not creative variants:

```js
// In handleTrigger(rt):
const eventType = rt.input?.trigger?.declaration?.eventType;
const triggerPayload = rt.input?.payload ?? {};
const triggerReason = rt.input?.trigger?.reason; // "natural" / "test_fire"
```

For `channel.message` triggers specifically, the `payload` is the
channel event:

```jsonc
// rt.input.payload when declaration.eventType === "channel.message"
{
  "message": {
    "channel": "email" | "telegram" | "...",
    "accountId": "primary",
    "senderId": "<address-or-id>",
    "chatId": "<thread-id>",
    "messageType": "text",
    "text": "<body>",
    "subject": "<email subject if applicable>",
    "ts": <epoch ms>
  },
  "contactId": "<resolved contact id, if any>",   // ← from contacts directory
  "contact": { ... }                              // full contact row, if resolved
}
```

`payload.contactId` is the runtime's contacts-directory match against
the inbound sender. Use this to associate the message back to the
campaign / known invitee. If `contactId` is null, the sender is
not in the directory — the flow MUST decide whether to add them
(via operator ask) or reject; see [[flowdown-compiler-contacts]].

For `webhook.fired`:

```jsonc
{
  "webhook": {
    "name": "<registered name>",
    "method": "POST",
    "headers": { ... },
    "body": <parsed or raw>,
    "url": "...",
    "receivedAt": <epoch ms>
  }
}
```

For `flow.control` (operator-initiated): `payload` is the entire
control body — typed by the flow author. Validate it against
`TRIGGER_PAYLOAD_SCHEMA` like any other input.

### HARD CONTRACT: strict input validation + structured exits

Treat the artifact as a state machine with a contract at every
entry boundary AND every exit boundary. Neither the runtime nor
the calling agent can recover gracefully from a flow that runs on
partial input and then "exits paused, missing X" — that's a
broken contract that wastes minutes of LLM time and leaves the
operator staring at silence.

**Every entry validates first, fails fast on missing input.**

For each `rt.reason` the flow accepts, validate at the top of
`main()` against a declared schema BEFORE any business logic.
Missing required fields → exit cleanly with a structured failure
result and a non-zero exit code.

**What "required input" means — envelope vs business state.**

The trigger validator MUST only check what the CHANNEL ADAPTER
guarantees on every inbound. Concretely, for `channel.message`:
`payload.message.channel`, `payload.message.accountId`,
`payload.message.senderId`, `payload.message.messageType`, and
text-or-rawText (one of these will be present). That's the
envelope contract — the runtime delivers those fields every time.

The trigger validator MUST NOT require business state — campaign
references, conversation ids the flow tracks itself, in-flight
session keys, ticket numbers, expected senders for a particular
campaign. These are derived AFTER the trigger fires by reading
the inbound and consulting flow-side persistent state. A trigger
that requires `payload.campaignRef` rejects the FIRST inbound
that's supposed to START a campaign — every kick-off is a
"missing_input" failure. Wrong layer.

The shape is:

1. **Trigger validator (at main entry)**: envelope only. Reject
   if the channel adapter somehow didn't include senderId, text,
   etc. That should never happen in practice but is the right
   contract boundary.
2. **Business-state branching (inside handleTrigger)**: parse the
   inbound, look it up against flow state (campaign id from
   subject prefix, contact id from sender, etc.), branch into
   "start new campaign" / "reply on existing campaign" /
   "unmatched, ask operator". No validator rejection — branching.

Treat the trigger validator like an HTTP framework's body-shape
check, and business-state matching like the route handler's
"does this user exist" lookup. Two different layers, two
different responses.

```js
async function main() {
  const rt = FlowdownRuntime.fromEnv();

  // Direct: validate rt.input against INPUT_SCHEMA (already covered above).
  if (rt.reason === "direct") {
    const input = validateEntryPointInput(rt.input, INPUT_SCHEMA);
    return handleDirect(rt, input);
  }

  // Trigger: validate trigger.payload against TRIGGER_PAYLOAD_SCHEMA
  // — the same shape principle. Don't silently run with whatever
  // arrived; the flow needs the same fields regardless of how it
  // was woken up. Read from the canonical envelope paths (see
  // "Canonical runtime envelope" above) — no creative variants.
  if (rt.reason === "trigger") {
    const eventType = rt.input?.trigger?.declaration?.eventType;
    const payload = rt.input?.payload ?? {};
    const check = validateAgainstSchema(payload, TRIGGER_PAYLOAD_SCHEMA);
    if (!check.ok) {
      await rt.error("missing required trigger payload fields", {
        code: "missing_input",
        missing: check.missing,
      });
      await rt.result({
        data: {
          ok: false,
          code: "missing_input",
          message: "Cannot start: missing required fields",
          missing: check.missing,
        },
      });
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
| **Success** | The business outcome was produced. | `await rt.result({data: {ok: true, ...businessResult}}); process.exit(0)` |
| **Can't start** | Required input missing/invalid. | `await rt.result({data: {ok: false, code: "missing_input", missing: [...]}}); process.exit(1)` |
| **Blocked** | External dependency unavailable / business rule failed. | `await rt.result({data: {ok: false, code: "blocked", reason: "..."}}); process.exit(1)` |
| **Crashed** | Unhandled exception. | Runtime auto-finishes with `artifact_failed`; uncaught exception turns into exit-non-zero. Don't swallow these. |
| **Suspended** | `rt.ask_*` / `rt.await` paused. | Not an exit; runtime resumes you when the ask/wait is satisfied. |

**FORBIDDEN PATTERNS — do not ship these:**

- `rt.result({data: {ok: true, paused: true, missing: [...]}})` — that's *"I gave up but I'm calling it success."* Use `{ok: false, code: "missing_input", missing: [...]}` + non-zero exit.
- Running business logic, then asking the operator mid-flow for fields that should have been on the trigger payload. If the field is "required to start," validate at entry.
- Catching an exception and returning `{ok: true}` — that's lying. Either recover and continue, or surface the error structurally.

**Why this matters:** the calling agent (main, another flow, the
coordinator) sees only `{flow_run.status, flow_run.output}` and
surfaces it to the operator. A structured `ok: false, code:
"missing_input", missing: [...]` becomes *"Couldn't start: I need
X, Y, Z."* A loose `ok: true, paused: true, missing: [...]`
becomes silence — the caller thinks the run succeeded.

**Full logging at every transition.** Use `rt.info` / `rt.error`
at each step boundary, around every `ask_*` / `await`, and on
every validation pass/fail. The activity timeline is the operator's
window into a flow they didn't write.

### Smoke guards on YOUR direct calls

`rt.notify_*` and mediator-bound `rt.ask_*` paths already dry-run
under `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`. Your direct npm
calls (Stripe, IMAP, raw `fetch`, file writes outside
`FLOWDOWN_APP_DATA_DIR`) are NOT covered — guard them yourself:

```javascript
const SMOKE = process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1";
if (!SMOKE) await stripe.charges.create({ ... });
```

### Long loops INSIDE one invocation

For batch work that genuinely belongs in one process invocation (no
ask, no suspension), use `rt.heartbeat` periodically and honour
`stopRequested === true`. Use `rt.progress` for visible progress and
`rt.status` at phase boundaries.

For batch work that should yield between items (better
crash-resumability + lets the platform schedule other work), suspend
on a self-rearming timer:

```javascript
return rt.await({ match: { kind: "timer", at: nowPlusMs(1000) } });
```

The artifact resumes on the next tick, processes the next chunk,
either suspends again or finishes. `batch-pipeline.mjs` is the
reference.

## Gotchas this system has actually hit

These are the failures that burn retry budget if you forget them. The
templates implement them all; check yours has them after editing.

### Things every artifact must do

1. **Three-branch resume dispatch.** Every `ask_*` produces exactly
   one of `ask.completed | ask.timeout | ask.failed`. The artifact
   MUST handle all three. Emitting only the happy path means timeouts
   and validation failures crash the run instead of degrading
   cleanly.

2. **`target: {kind: "operator"}` in production.** The runtime
   resolves it via the contacts directory + urgency to pick the right
   channel. Hard-coded sessionKeys in production are smoke-test
   affordances only. If a compiled flow ever uses `kind: "session"`
   without the smoke-override pattern below, that's a smell.

3. **Pass `greeting:` on every `ask_human`.** The runtime sends the
   greeting on the resolved channel BEFORE suspending so the operator
   gets pinged on Telegram / email / etc. instead of waiting silently.
   Suppressed for `target.kind:"session"` (the bound LLM sees
   PENDING_FLOW_ASKS on its next turn naturally). Default to a
   sensible greeting derived from the goal:
   ```js
   greeting: `Quick approval needed — ${summary}.`
   ```

4. **`ask_human({target:{kind:"operator"}})` REQUIRES the smoke
   override AND a smoke input mediatorSessionKey.** Without both,
   smoke can't resolve the operator destination — the ask returns
   without a `correlationId`, and the next `rt.await({match:{kind:
   "correlation", id: undefined}})` fails with `match.id is required`.
   This is the most-bitten smoke failure (3 of 4 r12 smoke runs).

   Two changes the artifact MUST make together:

   **(a)** Wrap the target with `smokeOverrideTarget` from helpers:
   ```js
   import { smokeOverrideTarget } from "flowdown-runtime/helpers";
   const target = smokeOverrideTarget(rt, { kind: "operator" });
   const ask = await rt.ask_human({ target, goal, schema, greeting });
   ```

   **(b)** The smoke tape's run input MUST include
   `mediatorSessionKey`. In `manifest.smokeTape` (or each
   `smokeRuns[].tape`), set the run-level `input` (NOT the per-tape
   payload):
   ```jsonc
   {
     "smokeRuns": [{
       "input": { "mediatorSessionKey": "smoke:<flow-name>" },
       "tape": [
         { "for": "ask_human:step=decide", "payload": { "outcome": "approved" } }
       ]
     }]
   }
   ```

   Without **(b)**, `smokeOverrideTarget` falls through to
   `{kind:"operator"}` and smoke tries to resolve a real channel —
   which fails with no contacts directory entry.

5. **Schemas are mandatory on `ask_*`.** For `ask_human`, the schema
   is recorded with the pending ask and the artifact reads the inbound
   reply payload (verbatim text + envelope) on resume — the artifact
   itself decides how strictly to enforce the schema (or call
   `rt.callAgentJson` to parse free-text into a structured shape). For
   `ask_agent`/`call_agent*`, the runtime validates the agent's reply
   against the schema (with retry up to 2x) before returning.
   Free-text answers use `{type: "string"}`; multi-outcome answers
   use `oneOf` discriminated by a `const` outcome field. Derive the
   schema from the FLOW.md outcome clauses — every variant the source
   mentions MUST appear in the schema.

6. **Checkpoint `__rt.step` before suspending.** `__rt.*` is the
   compiler's private state-machine namespace; the runtime no longer
   blocks artifact-side writes there. The resume handler reads
   `__rt.step` to dispatch to the right branch — if you don't write
   it before `rt.await`, the resume lands in the default case and
   the run looks broken.

7. **Keep action paths idempotent.** At-least-once delivery means the
   artifact can be re-spawned for the same resume event. Action paths
   (issue the refund, send the email, mark fulfilled) must be safe
   to replay — guard with state checks or external dedup keys.

### Things you'll be tempted to do but shouldn't

8. **Guard `rt.notify_human` against smoke even though the docs say
   it auto-dryruns.** Auto-dryrun works when the runtime can
   resolve the target. For `target.kind:"operator"` in a smoke
   workspace with no contacts directory entry, `notify_human`
   still returns an error and your trigger handler crashes before
   reaching `ask_human`. Always guard:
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

9. **Calling an LLM from inside a flow.** Four verbs, by use case:
   - `rt.callAgentJson({agentId, prompt, schema, timeoutMs})` —
     synchronous, returns the validated JSON. Best for "ask the LLM to
     decide / classify / extract" inside one wake.
   - `rt.callAgentText(prompt, opts?)` — synchronous, returns text.
     Best for "ask the LLM to draft a sentence" you'll then post.
   - `rt.callAgent(opts)` — synchronous, lower-level (lets you set
     `responseFormat` etc.). Same shape, more knobs.
   - `rt.askAgent({agentId, prompt, schema, hardTimeoutMs})` —
     fire-and-forget, returns `{correlationId}` immediately; the
     agent's structured reply arrives as `ask.completed` on the bus.
     Pair with `rt.awaitMatch({match: {kind: "correlation", id}})` to
     suspend the artifact and resume on the agent's reply. Best for
     long-running agent work where you don't want to block the wake.

   The agent's reply is validated against the schema (with retry).
   For human replies (channel-based, no LLM), use `rt.askHuman`
   instead — that completes only on a real inbound on the resolved
   conversation.

10. **Don't `tools_load` from artifacts.** That's an LLM-only
    affordance and risks the auto-bump deadlock (artifacts that have
    tried it have seen 100+ yield loops). Artifacts that need tool
    execution use `flow.runtime.tools.call` directly via the CLI /
    RPC surface.

11. **Don't pass `value: undefined` to `rt.state.set`.** The gateway
    validator throws "value is required" because `JSON.stringify`
    drops the field. Pass `null` for explicitly-empty state, or skip
    the call.

12. **Don't poll. Use `rt.await` with a timer matcher.** "Wait 5
    minutes then check" is
    `rt.await({match: {kind:"timer", at: nowPlusMs(5*60_000)}, timeoutMs: ...})`,
    not a `setTimeout` loop. The dispatcher's sweep handles it.

13. **`rt.callAgentText` output that reaches a human MUST be
    sanitised, and skills MUST be passed via the `skills` option, not
    a hand-rolled `skills_load` directive in the prompt.**

    Right shape:

    ```js
    const response = await rt.callAgentText(prompt, {
      agentId, timeoutMs,
      skills: config.skills,           // ← gateway resolves + prepends
      metadata: { step, skills: config.skills ?? [] },
    });
    const clean = sanitiseAgentText(response.text ?? "");
    ```

    Wrong — prepending an instruction telling the bound LLM to call
    `skills_load` itself. Models echo the directive back as literal
    text into customer-facing surfaces (the shape of bug this catches
    is a posted reply containing literal markup like
    `<skills_load names="..." />` followed by a JSON envelope).

    Also wrong — inlining the skill body into a hand-rolled prompt
    template. That keeps the body in two places and drifts on the
    next skill edit. The `skills` option resolves the body fresh on
    every call, no recompile needed.

    See `flowdown-compiler-credentials` §§ 2-6 for the full pattern.
    Pure programmatic consumers (a `callAgentJson` whose JSON schema
    validation guards the shape) still don't need `sanitiseAgentText`
    — the schema is the guard — but they SHOULD still pass `skills`
    if the call benefits from skill guidance.
