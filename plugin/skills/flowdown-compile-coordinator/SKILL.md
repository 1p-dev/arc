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

If preflight finds nothing missing, dispatch the single compile
worker.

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
