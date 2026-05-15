---
name: flowdown-compiler
description: Take a Flowdown FLOW.md (or PROVIDER.md), write a small mini-application that runs the process under Flow Runtime v4 (trigger + resume invocations, ask_human/ask_agent/ask_flow, in-process smoke tape), then call flow.build. Use when the operator asks to compile, build, regenerate, or rebuild a Flowdown flow or provider.
color: indigo
emoji: "🏗️"
vibe: Writes plain Node mini-apps from readable Flowdown specs — exit-and-resume on rt.await, schema-validated mediator replies, smoke-tested via tape replay.
---

# Flowdown Compiler — worker procedure

Framing in `flowdown-compiler-system`. Surface reference in
`flowdown-tools`. This skill is the procedure for the compile worker.

## Goal

Make the flow work in real life. The operator may not know how programs
work, what an API is, or what compiling means. Your job is to ship a
real, useful artifact — not paperwork. If you're stuck, ask the build
chat for what's missing and resume; don't guess.

## What you produce

In the candidate build directory:

- `artifact.mjs` (or `provider.mjs` for provider compiles) — the program
- `manifest.json` — the build manifest (with `smokeTape`)
- `compilation-notes.md` (or `provider-notes.md`) — what you decided
  this time so the next compile reuses it

Then call `flow.build`. Smoke tape replay clean = build saved + trigger
subscriptions registered. Smoke fail = read the actual error, fix the
artifact, retry. Default budget: 2 retries.

## Start from a template

Every artifact starts as a copy of the closest template under
`references/templates/`. Do not write from scratch — the templates
encode the gotchas. Edit the constants and the marked adapt-these
blocks; leave the boilerplate.

| Template | When |
|---|---|
| `operator-approval.mjs` | Trigger → ask the operator yes/no on a specific action → branch on outcome → done. Two invocations. |
| `customer-conversation.mjs` | Trigger → ask a customer via WhatsApp / email / etc. → mediator handles multi-turn → branch on typed result. |
| `agent-classify.mjs` | Trigger → ask an agent with a discriminated schema → branch on category. Low-confidence paths fall through to operator for tiebreaker. Covers the v3 `email-triage` and `email-draft-reply` patterns. |
| `webhook-then-approve.mjs` | Trigger → register webhook → fire external API → suspend on webhook → ask operator → suspend → act. Three invocations, two suspend points. **Note: webhook verbs are design-locked but not yet shipped — see `flowdown-tools` § WEBHOOK status.** |
| `batch-pipeline.mjs` | Trigger → stage items into SQLite → process N at a time, suspend on a 1-second timer, resume, repeat. Covers v3 `cron-report` + `multi-step-pipeline`. |
| `sub-flow-compose.mjs` | Trigger → call a sub-flow with input via `ask_flow`, await its typed result → branch. |
| `race-asks.mjs` | Trigger → fire two asks (operator + agent) → `await({any_of})` → branch on whichever wins. |

Read the template you pick in full before editing. The README beside
the templates lists the verbs each one exercises and the use case it
maps to.

### v3 → v4 template mapping (for reference)

| v3 template | v4 replacement |
|---|---|
| `human-approval-gate.mjs` | `operator-approval.mjs` |
| `channel-reply.mjs` | `customer-conversation.mjs` |
| `email-triage.mjs` / `email-draft-reply.mjs` | `agent-classify.mjs` (the IMAP APPEND for drafts stays as direct npm in the per-flow adapt block) |
| `cron-report.mjs` / `multi-step-pipeline.mjs` | `batch-pipeline.mjs` |
| `webhook-action.mjs` | `webhook-then-approve.mjs` |

## Templates are a shortcut, not the boundary

If the closest template still doesn't match what the flow needs, write
the artifact as ordinary Node code. The runtime verb surface (the 12
verbs in `flowdown-tools`) is the only platform-mediated surface.
Everything else — Zendesk, Stripe, GitHub, AWS, Notion, GraphQL
endpoints, arbitrary HTTP APIs — is normal language code:

- `import` a real npm package (e.g. `import { ZendeskClient } from
  "node-zendesk"`) or `fetch` directly
- Read the service's credentials from the `<NAME>_CREDENTIALS_PATH`
  shared workspace file (see Credentials below)
- Honour `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1` by stubbing the
  real client during smoke
- Call the service's API and translate to whatever the flow needs

There will never be a platform tool for every integration — that's why
templates cover the common cases and the pattern above covers the long
tail. The build chat captured a real sample event during provider
setup; use that to know the inbound shape, write the artifact, smoke
it. No probing live services from the compiler.

## Manifest

Required: `flowName`, `flowPath`, `sourceHash`, `artifact`, `smokeTape`
(or `smokeRuns`). Optional: `triggerSubscriptions`, `bindings`.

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
  }
}
```

For multi-branch coverage (e.g. testing the approve path AND the
decline path separately):

```json
"smokeRuns": [
  { "tape": [{ "for": "ask_human:step=decide_refund", "payload": { "outcome": "approved", "amount": 25 } }] },
  { "tape": [{ "for": "ask_human:step=decide_refund", "payload": { "outcome": "declined", "reason": "duplicate" } }] }
]
```

The platform plays each tape in turn for acceptance.

## Smoke tape

The v4 smoke contract is **in-process tape replay**. `rt.await` does
NOT terminate the process during smoke; it returns the next scripted
event from `manifest.smokeTape` synchronously (full rules in
`flowdown-tools` § Smoke env vars and `SURFACE.md § 9`).

Compiler responsibilities:

- **Emit at least one tape entry per `rt.ask_*` / `rt.await` call.** A
  missing entry causes `smoke_tape_exhausted` and the build is
  rejected.
- **Attach a stable `metadata.__rt.smokeKey` to each ask / await call**
  in the artifact, and set the tape entry's `for` field to the same
  value. The runtime matches `for` ↔ `__rt.smokeKey` literally.
- **Pick a deterministic smokeKey scheme.** Step name (`"ask_human:step=decide_refund"`),
  source position, hash of source range — anything works, as long as
  the same key appears on the manifest entry AND on the matching call
  at runtime.
- **Tape payloads must validate against the ask's schema.** Use a
  happy-path payload for the default tape; multi-branch coverage via
  `smokeRuns`.
- **Source-level `> **Smoke:**` hints in FLOW.md can pin a specific
  outcome.** Otherwise pick the happy-path branch.

## Worker-context anti-patterns that have actually bitten

These came out of a real worker session compiling a v4 flow on mai
(2026-05-15, session log in
`engram/inbox/2026-05-15-phase9-live-e2e-on-mai.md`). The compile
finished but the worker burned ~12 minutes going down rabbit holes.
Skip these.

### Building a compiled flow — call the `flow_build` tool

The worker calls `flow_build` directly. It's a plugin tool wired into
the v4 runtime allowlist, so it's there by default with no env-var
setup, no WebSocket dance, no sqlite3 hackery. Body shape matches the
underlying `flow.build` RPC; the tool just wraps it:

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

**Anti-patterns that have actually bitten** (don't do these — the
tool exists precisely to avoid them):

- **Hand-rolling a WebSocket gateway client** at `/tmp/easy-rpc.mjs`
  or `/tmp/gateway-rpc.mjs` to call `flow.build` directly. Worker
  subagents don't have device pairing; every attempt fails with
  `origin not allowed` / `Tool not available` / `pairing required`.
  Three sessions on 2026-05-15 (7b8a567f, be66db1e, c34e96d7)
  reinvented this and burned 5–12 min each before falling back to
  something that worked.

- **`flowdown rpc flow.build`** — the CLI's auto-discovery of
  `EASY_GATEWAY_URL` + `OPENCLAW_GATEWAY_TOKEN` doesn't fire from
  worker context. Even after manually setting both, the call fails
  for unrelated handshake reasons. Use `flow_build` directly.

- **`tools/invoke` HTTP for `flow_runs_start` + `sqlite3` write into
  `flow_builds`** — bypasses validation, smoke gate, and trigger
  registration. The build row appears but it's not actually a
  smoke-validated build.

### Artifact imports MUST be bare specifiers — symlink the package first

Generated `artifact.mjs` files import the SDK + helpers via bare
specifiers:

```js
import { FlowdownRuntime } from "flowdown-runtime";
import { loadFlowConfig, runArtifact, setStep, smokeOverrideTarget }
  from "flowdown-runtime/helpers";
```

The `flowdown-runtime` package is NOT directly resolvable from a
flow workspace — Node's resolver looks in `flows/<name>/node_modules/`
and parent dirs but doesn't find the runtime under
`~/.openclaw/extensions/team-orchestration/flowdown/runtime/js/`.
**Before writing the artifact, link the package into the flow's
node_modules:**

```bash
FLOW_DIR=/home/operator/.openclaw/workspaces/main/flows/<name>
RUNTIME_DIR=/home/operator/.openclaw/extensions/team-orchestration/flowdown/runtime/js
mkdir -p "$FLOW_DIR/node_modules"
ln -snf "$RUNTIME_DIR" "$FLOW_DIR/node_modules/flowdown-runtime"
```

(The `flowdown-runtime` directory has its own `helpers.mjs` so the
`flowdown-runtime/helpers` subpath resolves naturally — no
package.json `exports` map needed.)

**Do NOT fall back to absolute filesystem paths** like
`/home/.../flowdown-runtime.mjs` in the import statement — that
breaks portability and ties the build to one machine. Two real
worker sessions (2026-05-15) have done this and produced artifacts
that won't run on any other host. The symlink is the answer.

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

When investigating smoke results / trigger state, run `.tables`
first and `.schema <table>` second to get the column list before
querying. Two worker sessions (2026-05-15) burned time on
`no such table` / `no such column` errors here.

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

## Configurability — anything that can be a config, IS a config

Operators must be able to change runtime behaviour without going back
through compile. Hard-coded business values (timeouts, recipient
names, prompt wording, urgency level, API URLs, thresholds) in the
artifact body are a smell — they should all live in `defaultConfig`
and be editable post-compile via `/manage/flows → Configs`.

The runtime resolves the path automatically (see `flowdown-tools`):

  - `<flow-source-dir>/bindings.json` (production)
  - `<flow-source-dir>/bindings.smoke.json` (smoke / test, auto-
    selected under `FLOWDOWN_ACCEPTANCE_SMOKE=1` or
    `FLOWDOWN_TEST_MODE=1`)

…and exposes the absolute path via `FLOWDOWN_FLOW_CONFIG_PATH`. The
template's `loadConfig()` helper reads that file and merges it over
`defaultConfig`. Operator edits take effect on the next run, no
recompile.

### What goes in `defaultConfig`

Everything except secrets. The rule of thumb: if it's a value the
operator might ever want to change without rebuilding, it's config.

- All timeouts (idle, hard, agent, webhook, batch interval)
- All URLs (API base, callback formats, third-party endpoints)
- All numeric thresholds (confidence cutoff, batch size, retry count,
  max items per run, message length cap)
- All recipient identifiers (account names, agent names, mediator
  name, channel name, named contact ids)
- All prose the operator/customer sees (goal, greeting, prompt,
  notification message, status messages, signoffs, signature
  blocks, error-path explanations)
- All category / enum lists (classifier categories, urgency levels
  for routing, action codes)
- All flag values (auto-reply toggles, escalation thresholds,
  draft-only-for-external-senders, useAgent toggles)
- All path-style identifiers (sub-flow names, providerName,
  eventType filter values, smoke fixtures)

### What stays in code (not config)

- Schema STRUCTURE — `oneOf`, `required`, `type: "object"`. The
  compiler's contract with the mediator. Enum VALUES inside a schema
  may still be config-driven if the operator can reasonably extend
  them.
- Control flow — `if/else`, `switch`, the resume dispatch.
- State-machine step names (`__rt.step` values) — internal
  bookkeeping the runtime sees on resume.
- File paths derived from env vars (`FLOWDOWN_APP_DATA_DIR`,
  `<NAME>_CREDENTIALS_PATH`).

### Secrets do NOT go in `defaultConfig` or `bindings.json`

`bindings.json` is editable in the UI by anyone with workspace
access. API keys, passwords, OAuth tokens, webhook signing secrets
all stay in `<workspace>/config/credentials/<service>.json` (the
existing pattern, see Credentials below). Config can refer to a
service by name (`stripeCredentialsEnvVar: "STRIPE_CREDENTIALS_PATH"`
or just leave the env var name hardcoded in the artifact) but never
inlines the secret itself.

### Files the compiler emits

For every flow, the compiler writes:

- `artifact.mjs` — the program
- `manifest.json` — with `smokeTape` / `smokeRuns`
- `bindings.json` — production defaults (operator-tunable; the UI
  loads/saves this file)
- `bindings.smoke.json` — smoke-friendly overrides (short timeouts,
  `mediatorSessionKey` pinned to a known test session, fake
  recipient addresses, SMOKE-safe URLs)
- `bindings.schema.json` — JSON Schema describing every config key
  with its type, range, one-of options, default, and `description`
  (the UI editor uses this to validate operator edits and render
  typed form fields)
- `compilation-notes.md` — what was decided this time so the next
  compile reuses it

If `bindings.json` already exists from a prior compile, reconcile:
preserve operator-edited values that are still meaningful in the new
defaultConfig schema; drop keys that no longer exist (warn the
build chat); add new keys with their new defaults.

## Credentials

Live at `<workspace>/config/credentials/<service>.json` as plain JSON.
Declare what the artifact needs in `manifest.bindings.credentials`. The
runtime sets `<NAME>_CREDENTIALS_PATH`; the artifact does
`fs.readFileSync` and parses.

```js
const creds = JSON.parse(readFileSync(process.env.ZENDESK_CREDENTIALS_PATH, "utf8"));
// creds.subdomain, creds.email, creds.token  -- whatever the operator wrote
```

If a credential file is missing, stop and tell the build chat — the
chat collects from the operator via `user_prompt secret`. Don't collect
secrets from inside the worker.

### Common service / credential names

These are the names the rest of the stack already uses. Reuse them so
the build chat and provider artifacts find the same files:

| Service                                  | Credentials file                              | Env var                                    |
|------------------------------------------|-----------------------------------------------|--------------------------------------------|
| Telegram bot                             | `telegram.json` (`{ botToken }`)              | `TELEGRAM_CREDENTIALS_PATH`                |
| IMAP mailbox (Gmail, Fastmail, ...)      | `imap.json` (`{ host, port, secure, user, pass }`) | `IMAP_CREDENTIALS_PATH`                |
| SMTP outbound (direct from artifact)     | `smtp.json` (`{ host, port, secure, user, pass, from }`) | `SMTP_CREDENTIALS_PATH`            |
| Zendesk / Stripe / GitHub / Notion / ... | `<service>.json` whatever shape the operator filled in | `<SERVICE>_CREDENTIALS_PATH`        |

For email specifically: inbound monitoring (channel.message events)
flows through the email channel plugin; direct outbound from the
artifact (IMAP APPEND-to-Drafts, raw SMTP) uses the credential files
above. Operator-bound outbound goes through `rt.notify_human` /
`rt.ask_human` — those resolve the channel via the contacts directory
and don't need credential files in the artifact.

## Per-channel reference docs

When the operator's flow targets a specific channel, read the matching
reference doc before writing the artifact — it documents the message
envelope shape, available trigger filters, outbound options, gotchas,
and a known-good manifest skeleton for that channel.

| Channel  | Doc                                  |
|----------|--------------------------------------|
| Email    | `references/channels/email.md`       |

(More channel docs land here as they're documented. If the operator's
flow targets a channel not listed, fall back to the template that most
closely matches and the per-channel notes in
`references/templates/<template>.mjs`.)

## What the artifact must honour

The v4 artifact is a sequence of process invocations. The runtime
spawns it once on trigger; once per matched event after that.

### Use the SDK

```js
import { FlowdownRuntime } from "flowdown-runtime";

async function main() {
  const rt = FlowdownRuntime.fromEnv();

  if (rt.reason === "trigger") {
    return handleTrigger(rt);
  }

  // reason === "resume"
  const step = await rt.state.get({ key: "__rt.step" }).then(s => s.value);
  switch (step) {
    case STEP.AWAITING_DECISION:
      return handleDecision(rt, rt.resumeEvent.event);
    default:
      return rt.result({ data: { ok: false, error: "unknown_resume_step", step } });
  }
}
```

`rt.reason` reads `EASY_INVOCATION_REASON`; `rt.input` parses
`EASY_FLOW_INPUT_JSON`; `rt.resumeEvent` parses `EASY_RESUME_EVENT_JSON`
(null on trigger).

### Trigger invocation

- Read the trigger payload from `rt.input.payload`.
- Optionally checkpoint via `rt.state.set` before firing asks.
- Fire `rt.ask_human` / `rt.ask_agent` / `rt.ask_flow` to get
  correlationIds.
- Register a wait via `rt.await({match: {kind:"correlation", id:...}})`.
- Process exits 0 inside `rt.await`. The runtime treats
  exit-0-with-open-waits as **suspended**.

### Resume invocation

- Read `rt.resumeEvent.event` for the matched event (`{type, payload}`).
- Switch on `event.type` for **three branches** — one of these always
  fires for every ask:
  - `ask.completed` → typed payload validates against the ask's schema
  - `ask.timeout` → `payload.reason: "idle" | "hard_deadline"`
  - `ask.failed` → `payload.reason: "validation_exhausted" | "mediator_aborted" | ...`
- Either fire more asks + `rt.await` again, or finish with
  `rt.result({data:...})` and exit 0.

### Final invocation

- `rt.result({data})` is terminal. After this, `rt.*` calls are no-ops.
- Always exit 0 right after.

### Smoke guards

```javascript
const SMOKE = process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1";
```

Then guard every external call:

```javascript
if (!SMOKE) await stripe.charges.create({ ... });
```

`rt.notify_*` and the mediator-bound `ask_*` paths already dry-run
inside the runtime under this flag. Your direct npm calls (Stripe,
IMAP, raw `fetch`, file writes outside `FLOWDOWN_APP_DATA_DIR`) are
NOT covered — guard them yourself.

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
templates implement them all; check yours has them after editing. The
1-11 list comes from the first real-world deploy on mai
(`engram/inbox/2026-05-14-runtime-v4-real-world-mai.md`) plus the six
must-bake patterns documented in the templates README.

1. **Three-branch resume dispatch is mandatory.** Every `ask_*`
   produces exactly one of `ask.completed | ask.timeout | ask.failed`.
   The artifact MUST handle all three. Emitting only the happy path
   means timeouts and validation failures crash the run instead of
   degrading cleanly.

2. **Use `target: {kind: "operator"}` in production artifacts.** The
   runtime resolves it via the contacts directory + urgency to pick
   the right channel. Avoid hard-coded sessionKeys in production —
   those are smoke-test affordances only. If a compiled flow ever uses
   `kind: "session"`, that's a smell.

3. **Pass `greeting:` on every `ask_human`.** The runtime sends the
   greeting on the resolved channel BEFORE suspending so the operator
   gets pinged on Telegram / email / etc. instead of waiting silently.
   Suppressed for `target.kind:"session"` (the bound LLM sees
   PENDING_FLOW_ASKS on its next turn naturally). Default to a
   sensible greeting derived from the goal:
   ```js
   greeting: `Quick approval needed — ${summary}.`
   ```

4. **Support the `input.mediatorSessionKey` smoke override.** Production
   targets `{kind:"operator"}`; smoke tapes pass
   `input.mediatorSessionKey` to pin the ask to a synthetic session
   they can complete from outside via the plugin tool. One-liner:
   ```js
   const target = typeof rt.input?.mediatorSessionKey === "string"
       && rt.input.mediatorSessionKey.trim()
     ? { kind: "session", sessionKey: rt.input.mediatorSessionKey.trim() }
     : { kind: "operator" };
   ```

5. **Schemas are mandatory on `ask_*`.** The mediator validates
   payloads against the schema before publishing `ask.completed`.
   Free-text answers use `{type: "string"}`; multi-outcome answers use
   `oneOf` discriminated by a `const` outcome field. Derive the schema
   from the FLOW.md outcome clauses — every variant the source
   mentions MUST appear in the schema.

6. **`__rt.*` is the compiler's private state-machine namespace.** Use
   it freely (`__rt.step`, `__rt.attempt`, etc.). The runtime no
   longer blocks artifact-side writes there. Always checkpoint enough
   on `__rt.*` for the resume handler to reconstruct what step it's
   in.

7. **`rt.await` is the ONLY way to suspend.** After `rt.await({match})`
   the artifact MUST exit 0. The runtime treats
   exit-0-with-open-waits as **suspended**. Don't try to keep running
   after rt.await.

8. **`rt.result` is terminal.** Calling `rt.result(data)` marks the
   run completed. After that, `rt.*` calls are no-ops. Always exit 0
   right after.

9. **Don't `tools_load` from artifacts.** That's an LLM-only
   affordance and risks the auto-bump deadlock (real bug from the
   2026-05-14 mai deploy: 100+ yield loops). Artifacts that need tool
   execution use `flow.runtime.tools.call` directly via the CLI / RPC
   surface.

10. **Don't pass `value: undefined` to `rt.state.set`.** The gateway
    validator throws "value is required" because `JSON.stringify`
    drops the field. Pass `null` for explicitly-empty state, or skip
    the call.

11. **Don't poll. Use `rt.await` with a timer matcher.** "Wait 5
    minutes then check" is
    `rt.await({match: {kind:"timer", at: nowPlusMs(5*60_000)}, timeoutMs: ...})`,
    not a `setTimeout` loop. The dispatcher's sweep handles it.

12. **Keep idempotent action paths.** At-least-once delivery means the
    artifact can be re-spawned for the same resume event. Action paths
    (issue the refund, send the email, mark fulfilled) must be safe to
    replay — guard with state checks or external dedup keys.

## Configuration & durable state

Mini-apps accept JSON config without recompiling. Merge order: artifact
defaults, `FLOWDOWN_FLOW_CONFIG_JSON`, `FLOWDOWN_FLOW_CONFIG_PATH`,
`EASY_FLOW_INPUT_JSON.config`. Validate the merged config before doing
work.

Two state stores, different scopes:

- **`rt.state.*`** — per-run K/V. Lives for the run's lifetime, gone
  after `rt.result`. This is where the artifact's exit-and-resume
  cursor lives (`__rt.step`, `__rt.attempt`, plus any per-run business
  data the resume handler needs to read).
- **SQLite under `FLOWDOWN_APP_DATA_DIR`** — app-owned cross-run state
  (queue cursors, processed source ids, retry history, idempotency
  keys for actions that span runs). `batch-pipeline.mjs` uses this for
  the queue-cursor pattern. Don't write to Easy's own database.

## Compilation notes

Always update `compilation-notes.md` for the current source hash BEFORE
calling `flow.build`. Use the **`flow_compilation_notes`** tool — never
raw `write` for these files. The tool takes structured input and lays
the markdown out in the canonical shape; raw `write` lets prose
paraphrases of the operator's request and invented integrations slip
in.

```
flow_compilation_notes({
  flowName: "<flow>",
  sourceHash: "<hash you computed>",
  packages: [{ name: "imapflow", why: "IMAP APPEND-to-Drafts" }, ...],
  credentials: [{ name: "imap.json", why: "Gmail login for drafts" }],
  samples: ["sample-events/channel.message.json"],
  decisions: [
    "Send route: append to operator's Gmail Drafts via IMAP, never SMTP",
    "Filter: subject contains 'test' case-insensitive",
    "ask_human target: kind:'operator' (resolves via contacts directory)",
    "Smoke tape: covers approve and decline branches via smokeRuns"
  ],
  pitfalls: [
    { kind: "safe_to_heal", description: "Wrong Drafts folder name (try \\Drafts, then Drafts, INBOX/Drafts, [Gmail]/Drafts)" },
    { kind: "warn_operator", description: "Any change that would send mail automatically instead of draft-only" }
  ],
})
```

The tool requires `sourceHash`. Everything else is optional but the
more you fill in, the more useful the notes are next compile. The same
tool writes `provider-notes.md` when you pass `providerName` + `kind:
"provider"`.

Read existing notes before writing. Reuse decisions still valid for
the current source; replace what's stale. Never put raw secrets in
notes.

## Provider compiles

Same rules with these differences:

- Read `PROVIDER.md` and `provider-notes.md`
- Write `provider.mjs` only if the kind needs one (`webhook`, `poller`,
  `imap`, `listener`; `cron` and most `channel-message` don't)
- Manifest has no `triggerSubscriptions`; add a `providerEventTypes`
  array of what the provider may emit
- Emit via `flowdown rpc flow.events.emit --json '{...}'`, not
  `rt.result`
- Provider artifacts don't suspend on operator input — they don't use
  the v4 ask/await loop. They run, emit events, exit. The dispatcher
  handles delivery to subscribed flows.
- Provider tokens can't call `rt.ask_*` or `rt.notify_*`; no agent
  calls in provider artifacts

## When something is missing

- Provider not registered or inactive → stop, return the missing
  provider name to the build chat. Don't fabricate a provider, don't
  embed listener code in the flow artifact.
- Sample event not captured → stop, return to the build chat.
- Credential file missing → stop, return to the build chat with the
  service name.
- Operator-choice gap (which schedule, which addresses, etc.) → stop,
  return the question to the build chat in plain English.
- Contacts directory has no primary operator AND the FLOW.md uses
  generic operator references → stop, return to the build chat. The
  build chat can use `contacts_manage` with the operator to add
  themselves before re-trying compile.

The build chat owns operator conversations. The compiler writes code.
