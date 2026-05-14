---
name: flowdown-compile-coordinator
description: Coordinate a managed Flowdown compile job. Use only inside a coordinator run after flowdown-compile has created the compile job. Dispatches one compile worker, monitors the result, returns to the build chat.
color: indigo
emoji: "🧭"
vibe: Single-worker compile coordinator: confirm provider readiness, dispatch compile, return result.
metadata:
  openclaw:
    emoji: "🧭"
tier: core
tags: [flowdown, compile, coordinator, builds]
disable-model-invocation: true
---

# Flowdown Compile Coordinator

Use this only inside the coordinator session for a Flowdown compile or
recompile job.

## Goal

Confirm what the compile worker needs is in place, dispatch one
worker, return the result to the build chat. The worker writes the
artifact and calls `flow.build`; you don't.

Framing in `flowdown-compiler-system`. Worker procedure in
`flowdown-compiler`.

## Job hygiene

One flow (or one provider), one compile attempt, per job. If the job
title, slug, plan, or task history mentions another flow, treat the
job as contaminated — stop and report that the build chat must start
a fresh compile job via `flowdown-compile`.

Generic titles like "Compile Flowdown Flow" are invalid because
`job_create` derives duplicate slugs from generic titles. Title and
slug must name this specific flow + this specific attempt.

## Load

- `job-coordinator`
- `flowdown-tools`
- `flowdown-compiler-system` (already in your prompt)
- this job's instructions
- the target `FLOW.md` (or `PROVIDER.md`)

## Preflight

Run these checks in the coordinator session before dispatching:

1. **Source + lint.** Confirm the source file exists and is non-empty.
   Build chat should already have linted; if not, stop and report.
2. **Providers.** For each external source named in `## Trigger`, call
   `flow.providers.list` and confirm a provider with a matching
   `eventType` is `state: "active"`. If missing or draft/disabled,
   stop and return the missing provider names to the build chat.
   Don't author or activate providers from the coordinator.
3. **Sample events.** For each required provider, confirm
   `trigger-providers/<name>/sample-events/` has a real captured
   sample for the relevant event type. If not, return to the build
   chat — provider setup didn't capture enough.
4. **Credentials.** Confirm `<workspace>/config/credentials/` has
   files for every service the flow obviously needs. The expected
   names match the table in `flowdown-compiler` → Credentials:
   - Telegram bot → `telegram.json`
   - Inbound email monitoring → `imap.json`
   - Direct email outbound from artifact (drafts, raw SMTP) → `smtp.json`
   - Anything else (Zendesk, Stripe, GitHub, Notion, ...) → `<service>.json`

   Read FLOW.md for outbound shape. If the flow drafts replies in the
   operator's Drafts folder (template: `agent-classify.mjs` with the
   IMAP APPEND in the per-flow adapt block), the artifact does its
   own IMAP APPEND and needs `imap.json` — even if the inbound is
   already covered by the email channel-message provider.
   Operator-bound outbound that goes through `rt.notify_human` /
   `rt.ask_human` does NOT need a credential file in the artifact —
   the runtime resolves the channel via the contacts directory.
   If a clearly-needed file is missing, return the service name to the
   build chat. Don't try to author or fill credentials from here.
5. **Contacts directory primary operator.** If the FLOW.md uses
   generic operator references (an `**ASK OPERATOR:**` clause without
   naming a specific contact), confirm the contacts directory has a
   `primary` contact for kind `operator`. Call
   `flow.runtime.contacts.primary` (or have the worker call
   `rt.contacts.find` against the directory at compile time — but
   simpler to check upfront here). If absent, return to the build
   chat — the chat can use the `contacts_manage` agent tool to add
   the operator. Without a primary, `target:{kind:"operator"}`
   resolution fails at run time.
6. **Plan.** Write a short `plan.md` with exactly one downstream task:
   "compile and accept the build". No setup/validate/accept split.

If preflight finds nothing missing, write a comprehensive compile
plan (next section) and dispatch the single compile worker with the
plan as the brief.

## The compile plan — comprehensive, so the worker just executes

The worker session should not have to re-derive design decisions from
the FLOW.md. Your job as coordinator is to do that derivation once,
in this session, with full context (the operator's chat history, the
contacts directory, the providers list, the credential files), and
hand the worker a complete plan it can execute on.

Write the plan to `plan.md` in the job. Sections:

### 1. Template choice + rationale

Which v4 template best matches the FLOW.md, and a one-paragraph
"here's how it maps". One of:

- `operator-approval` — Trigger → ask operator yes/no → branch
- `customer-conversation` — Multi-turn customer chat via mediator
- `agent-classify` — LLM categorisation + branch (low-confidence
  → operator escalation)
- `webhook-then-approve` — External callback then operator confirm
- `batch-pipeline` — Queue + self-rearming timer await
- `sub-flow-compose` — Parent calls a child via `ask_flow`
- `race-asks` — Operator vs agent any_of race

### 2. Config inventory — every operator-tunable knob

For every value the operator might want to change post-compile,
write a row:

| Key | Type | Default | UI label | Description (for bindings.schema.json) |
|---|---|---|---|---|
| `idleTimeoutMs` | number | `1800000` | "Operator idle timeout (ms)" | "How long the operator has to start engaging before the soft timer fires." |
| `urgency` | "fyi" \| "normal" \| "critical" | `"normal"` | "Operator notification urgency" | "Drives operator routing — which configured channel handles this." |
| `goal` | string | `"Approve refund: {summary}"` | "Mediator goal" | "What the mediator says to the operator. {summary} is interpolated from the trigger payload." |

Source for each row: read the FLOW.md prose. "Every 30 minutes" →
`pollIntervalMs: 1800000`. "Ask Frank" → `operatorContactId: "frank"`
+ a comment explaining the contact-directory lookup. "Decline if
fraud" → `fraudDeclineReasons: ["fraud", "stolen_card"]`. "Send via
Telegram" → `channel: "telegram"`, `account: "support"`.

The rule of thumb: anything in the FLOW.md that's a number, an
identifier, a piece of prose, a category list, or a flag becomes a
config row. Hard-coded business values in the artifact body are a
smell.

### 3. Smoke config overrides (`bindings.smoke.json` contents)

Smoke-friendly versions of the same keys: short timeouts, a pinned
`mediatorSessionKey`, fake recipient addresses, SMOKE-safe URLs,
fixture inputs. Worker writes these as a sibling JSON file.

### 4. Schema definitions per `ask_*`

For each `rt.ask_*` the artifact will fire, the discriminated-union
schema derived from FLOW.md outcome clauses:

```json
{
  "oneOf": [
    {
      "type": "object",
      "required": ["outcome"],
      "properties": { "outcome": { "const": "approved" } },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": ["outcome", "reason"],
      "properties": {
        "outcome": { "const": "declined" },
        "reason": { "type": "string", "minLength": 1 }
      },
      "additionalProperties": false
    }
  ]
}
```

Every variant the FLOW.md mentions MUST appear in the schema; the
mediator only completes with one of these.

### 5. Smoke tape entries

One entry per `ask_*` / `await` the artifact will fire, with the
`for` smokeKey and the happy-path payload that validates against the
ask's schema:

```jsonc
[
  {
    "for":     "ask_human:step=decide_refund",
    "payload": { "outcome": "approved" }
  }
]
```

For multi-branch coverage (testing both approve and decline paths),
provide `smokeRuns: [{tape:[...]}, {tape:[...]}]`.

### 6. Gotchas relevant to THIS flow

Read through the v4 compiler's gotchas list (see `flowdown-compiler`
§ "Gotchas this system has actually hit") and call out any that apply
to this specific flow:

- Pattern A vs B/C decision (persistent channel vs ephemeral)
- Webhook-not-yet-shipped (if FLOW.md references webhook callbacks)
- Contacts directory dependency (if FLOW.md uses generic operator
  references)
- Idempotency hazards (if action paths are not naturally idempotent)
- Anything else surface-relevant.

### 7. Files to write

The worker writes:

- `artifact.mjs`
- `manifest.json` (with `smokeTape` / `smokeRuns`)
- `bindings.json` (the production config defaults from the inventory)
- `bindings.smoke.json` (the smoke overrides)
- `bindings.schema.json` (JSON Schema describing the config keys)
- `compilation-notes.md` (via the `flow_compilation_notes` tool)

The worker reads the plan, fills in the code, calls `flow.build`. No
re-deriving the spec inside the worker session. If the worker hits
something the plan didn't anticipate, it returns to the coordinator
(this session) for a plan amendment rather than guessing.

## Dispatching

The compile task assigns the `flowdown-compiler` skill to a worker.
The worker reads the source, the notes, the sample events, writes
`artifact.mjs` + `manifest.json` (with `smokeTape`), updates the
notes, and calls `flow.build`. Worker handles its own smoke-failure
retry budget (2 retries by default).

You do not call `flow.build`. You do not review the manifest. You do
not validate the artifact files. The smoke tape replay inside
`flow.build` *is* the validation.

## Result handling

Worker returns:

- success: `{ status: "accepted", buildId, smokeRunId, registeredSubscriptions }`
- failure: `{ status: "rejected", error, partialFiles? }`

Record on the job and hand back to the build chat. Don't call
`operator_notify` from the coordinator — the build chat owns
operator-facing delivery.

### Common rejection categories

- **Smoke failure** (artifact crashed): return error to build chat.
  Chat may retry, ask the operator a clarifying business question, or
  flag the source for changes.
- **Static-check failure** (manifest field missing/wrong): compiler
  bug; return with a note to fix the compiler skill.
- **Missing provider mid-compile** (worker noticed a second source
  the chat missed): return the provider name. Chat runs provider
  setup and dispatches a fresh compile.

The coordinator does not retry the whole compile job autonomously —
one compile job, one attempt. If the build chat wants to try again,
it creates a fresh compile job.

## Resuming a stuck worker

If a worker looks silent or failed, before spawning a fresh one:

- Read `job_status`. Treat abrupt ends with no `task_fail` reason
  (gateway restart, generic timeout) as recoverable.
- Read `session_digest` of the prior worker.
- Check the workspace for partial artifacts.

Resume the existing session if usable work survived. Only retry fresh
when you can name why the previous worker stopped.

## Constraints

- Don't split into validate/accept/deliver tasks. One task: compile +
  accept.
- Don't write the artifact yourself.
- Don't call `flow.build` directly.
- Don't author or activate providers (build chat's job).
- Don't `operator_notify` to announce acceptance.
- Don't read prior compile output from sibling flows. Per-flow
  isolation.
