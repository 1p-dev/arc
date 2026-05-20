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

## What you'll find

You're the coordinator session for a single compile attempt. Your
incoming context:

- A **job** named for one specific flow + one specific attempt
  (title and slug are derived from the flow name + a unique suffix).
- A **brief** in the job's description naming the workspace, the
  absolute FLOW.md path, and the flow name.
- An **empty `plan.md`** in the **job's** workspace path (you write
  it). The job-scoped path is `jobs/<YYYY>/<Month>/<job-slug>/plan.md`
  (the brief gives you the exact `basePath`). **Never read or write a
  bare `plan.md` from the workspace root** — that's a leftover from
  a different job and acting on it will short-circuit your work.
- A **build chat** that already ran pre-flight (lint, providers,
  credentials, contacts) and is waiting for your result.

Your job: write the comprehensive plan, dispatch one compile worker
with the plan as their brief, return the worker's result to the
build chat. **You do not write the artifact. You do not call
`flow.build`.** Smoke tape replay inside `flow.build` IS the
validation.

## Goal

Confirm what the compile worker needs is in place, dispatch one
worker, return the result to the build chat. The worker writes the
artifact and calls `flow_build`; you don't.

Framing in `flowdown-compiler-system`. Worker procedure for
`kind: node` (the default) in `flowdown-compiler-node`; future kinds
get sibling skills (`flowdown-compiler-<kind>`). Surface reference
(smoke contract, exit codes) in `flowdown-tools`.

## Job hygiene

One flow (or one provider), one compile attempt, per job. If the job
title, slug, plan, or task history mentions another flow, treat the
job as contaminated — stop and report that the build chat must start
a fresh compile job via `flowdown-compile`.

**You MUST spawn the compile worker.** A coordinator that calls
`task_complete` / `run_complete` without first spawning the
flowdown-compiler worker is a bug — it lies to the build chat about
having compiled the flow. The "reconcile from a living plan"
shortcut applies ONLY to genuine resumption (your previous
coordinator session crashed or timed out and you're picking up where
it stopped) — and even then you must verify the named build id
exists in `flow_builds` and matches THIS job's flow before reporting
it. Never trust a `plan.md` you didn't write yourself in this
session.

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
   names match the table in `flowdown-compiler-node` → Credentials:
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

**The plan is real — the compiler will follow it line by line.** This
is not a status doc and not a checkpoint summary. Whatever you put
in the plan, the worker will treat as authoritative design
decisions. Whatever you leave out, the worker has to guess or
re-derive in a shallower context than yours. Sparse plans → shallow
artifacts.

**Think creatively about the problem before writing.** The
coordinator's job isn't to mechanically fill in Section 0 → Section
10 from the FLOW.md surface text. It's to design the artifact
intelligently. That means:

- **Investigate the involved services.** If the flow touches an API
  (Zendesk, Stripe, GitHub, Slack, Calendly, an internal endpoint,
  anything), USE `WebSearch` or the `context7` docs MCP to read the
  CURRENT API surface — not your training-baked knowledge of how it
  worked two years ago. Confirm: does it expose webhooks today? what
  scopes does the credential need? what's the rate limit? what
  events does the operator's account see?
- **Check the credentials' actual capabilities.** Don't assume the
  token in `<workspace>/config/credentials/<service>.json` has the
  scope you need. If the plan calls for webhook registration,
  describe how the worker should verify the token can hit the
  registration endpoint (a `GET /webhooks` probe is usually free and
  tells you immediately).
- **Look at the FLOW.md as a brief, not a spec.** The operator wrote
  prose. Your job is to translate that into the lowest-friction
  shape that satisfies the intent. If the operator wrote "every
  hour, check for new tickets" but the service supports webhooks,
  the plan says webhooks — and explains the translation in the
  template-choice rationale (Section 1).
- **Read prior `compilation-notes.md` for this flow.** Every prior
  decision is in there. Reuse what's still valid; supersede what's
  stale; never silently contradict.
- **Surface the gnarly bits.** If the plan needs the operator to do
  something out-of-band (set a webhook secret in their Zendesk
  admin, install a skill, add a contact), say so explicitly in the
  plan's "Operator Decisions" section so the build chat asks before
  dispatching the worker.

A plan that says "TBD" or "the worker will figure out X" is a
coordinator failure. A plan that's just `flowdown-compiler-system §
template-mapping` reproduced verbatim is also a failure — that's
boilerplate, not design. The worker session lost focus the moment
it had to make a structural decision without a plan to execute
against. If you don't have enough context to answer a section, ASK
the build chat for the missing context before writing the plan.

**Every section below is mandatory** and must contain a concrete
answer for THIS flow.

Write the plan to `plan.md` in the job. Sections in order:

### 0. Decision gates — mandatory Q&A before anything else

Don't start the plan body until every question below has a written
answer. Each answer goes into the plan as a verbatim line under the
question. If you can't answer one, ASK the build chat — don't guess.

**External service?** Does the FLOW.md mention Zendesk, Stripe,
GitHub, Slack, Calendly, IMAP/SMTP, a webhook endpoint, OR any HTTP
API call? If yes → answer the next set:
  - **Gateway capability check**: BEFORE picking webhooks, call
    `flow.runtime.capabilities()` and inspect `webhooks.available`.
    If `false`, the reason names a missing env var (typically
    `OPENCLAW_PUBLIC_URL`). Two options: (a) refuse the compile and
    return the reason verbatim to the build chat so the operator can
    set the env var, OR (b) fall back to polling and document the
    capability-gate state in `compilation-notes.md`. NEVER emit a
    `webhook.fired` trigger when `webhooks.available === false` —
    the URL we'd mint is unreachable from outside the gateway.
  - **Webhooks available?** Check via WebSearch / context7 / known
    list in `flowdown-compiler-triggers`. Yes / no.
  - **Programmatic registration?** Can the credentials we already
    have register a webhook on that service? Yes / no.
  - **Decision (verbatim)**: write one of:
    - "Use webhooks because `<service>` supports them and
      `<credential>` can register them."
    - "Use polling because `<specific reason>` (no webhook support
      in the API / operator-chose for rate-limit reasons / one-off
      cron with no real-time need)."
  - No "we'll see" — pick one. If neither fits, ASK the build chat.
  - **Webhook registration plan** (only if decision is webhooks): the
    plan MUST name (a) the exact recipe (per-service shell in
    `flowdown-compiler-triggers` § "Programmatic webhook registration —
    exact recipes" — cite the section), (b) Path A vs Path B, (c) for
    Zendesk-class services (webhook + routing-trigger combo) the FULL
    list of triggers to create, one per declared event-type. Whoever
    follows the plan (worker, or coordinator at acceptance time) is
    going to run the recipe and capture the ids into
    `compilation-notes.md` under `external-webhook-registration:`.
    A flow that compiles with `webhook.fired` triggers in our DB but
    no `external-webhook-registration:` block in
    `compilation-notes.md` is dead on arrival — events arrive at the
    external service and nobody told it where to POST.

**Direct-callable?** Does the FLOW.md have a `## Entry Point`
section?
  - If yes — the flow is invokable directly by an agent or operator
    via `flow_runs_start({flowName, input})`. The worker MUST:
    - Embed the parsed input schema in the artifact (the linter
      populated `parsedFlow.entryPoint.inputSchema`).
    - Emit `manifest.entryPoint = { inputSchema, exampleCall }`.
    - Wire `main()` to branch on `rt.reason === "direct"` and call
      `validateEntryPointInput(rt.input, INPUT_SCHEMA)` at the top.
    - If the flow ALSO has `## Trigger`, handle both `"direct"` and
      `"trigger"` reasons (EP3 warning in the lint).
  - If no — flow is trigger-only; no `entryPoint` in the manifest;
    main() handles `"trigger"` and `"resume"` only.

**Existing trigger rows?** Load the `flow-triggers` toolset and call
`flow_triggers_list({flowName, workspaceId})`.
  - If empty or all rows match the current source → write "N/A, clean".
  - If any rows have `lastError` containing "recompile and accept"
    OR their `flowPath` / `declaration` doesn't match the current
    source → list each id and propose
    `flow_triggers_unregister_flow` as a step in the plan. The worker
    will run it before producing the new manifest.

**Credentials?** Grep the FLOW.md + sibling `scripts/` for
`<NAME>_TOKEN`, `<NAME>_API_KEY`, `<NAME>_PASSWORD`,
`<NAME>_CREDENTIALS_PATH`. For each:
  - Verify `<workspace>/config/credentials/<service>.json` exists.
  - If missing, the plan MUST request the build chat collect it via
    `user_prompt secret` before dispatching the worker. Do NOT
    dispatch with a missing credential — the worker will hit
    pre-flight Check 2 and fail.

**Skills (RUN SKILL refs)?** Grep the FLOW.md for `**RUN SKILL:**`.
  - For each, verify the skill is installed in the workspace + global
    catalog (the linter's R2 check fires at lint time; this is the
    runtime catalog verify).
  - List the names; they ALL go into `config.skills` of the artifact
    and the artifact passes that array as `skills:` on every LLM-
    bound `ask_*` / `callAgentText` / `callAgentJson` call. The
    gateway resolves each name to its SKILL.md body and auto-prepends.
    No `skillPreamble`. Per `flowdown-compiler-credentials` § 2.

**People (ASK OPERATOR / named contacts / `channel:operator`)?** Grep
the FLOW.md for `**ASK OPERATOR**`, named-person mentions, and
`channel:operator`.
  - For each named contact id, verify via the contacts directory
    (per `flowdown-compiler-contacts`).
  - If `kind:"operator"` is used, verify `list_main` has a primary
    operator. If not, plan MUST request the build chat add one.

**Logging level expectation?** State what `defaultConfig.logLevel`
will be (default `"info"`), and whether `logEvery` makes sense for a
batch-pipeline flow.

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

For every value the operator might want to change post-compile, write
a row in the plan:

| Key | Type | Default | UI label | Description |
|---|---|---|---|---|
| `idleTimeoutMs` | number | `1800000` | "Operator idle timeout (ms)" | "How long the operator has to start engaging." |
| `urgency` | enum | `"normal"` | "Operator notification urgency" | "Drives operator routing." |
| `goal` | string | `"Approve refund: {summary}"` | "Mediator goal" | "{summary} interpolates from trigger payload." |

What goes in / what stays out / why secrets stay separate — see
`flowdown-compiler-system` § Boundaries (the `bindings.json` bullet)
and `flowdown-compiler-node` § Configurability for the full rules. Your
job here is to do the inventory; the worker writes the actual
`bindings.json` / `bindings.smoke.json` / `bindings.schema.json`
files from your plan.

Source for each row: read the FLOW.md prose. "Every 30 minutes" →
`pollIntervalMs: 1800000`. "Ask Frank" → `operatorContactId: "frank"`.
"Decline if fraud" → `fraudDeclineReasons: ["fraud", "stolen_card"]`.
"Send via Telegram" → `channel: "telegram"`, `account: "support"`.

Rule of thumb: anything in the FLOW.md that's a number, an
identifier, a piece of prose, a category list, or a flag becomes a
config row.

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
`for` smokeKey and a payload that validates against the ask's
schema:

```jsonc
[
  {
    "for":     "ask_human:step=decide_refund",
    "payload": { "outcome": "approved" }
  }
]
```

Full smoke contract (one-process replay, env vars, `for` ↔
`smokeKey` matching, `smokeRuns` shape) lives in `flowdown-tools`.
For multi-branch coverage, list both happy and unhappy paths in
`smokeRuns: [{tape:[...]}, {tape:[...]}]`.

### 6. Gotchas relevant to THIS flow

Read through the v4 compiler's gotchas list (see `flowdown-compiler-node`
§ "Gotchas this system has actually hit") and call out any that apply
to this specific flow:

- Pattern A vs B/C decision (persistent channel vs ephemeral)
- Webhook-not-yet-shipped (if FLOW.md references webhook callbacks)
- Contacts directory dependency (if FLOW.md uses generic operator
  references)
- Idempotency hazards (if action paths are not naturally idempotent)
- Anything else surface-relevant.

### 7. Pre-flight ladder — what the worker will verify before flow_build

The worker runs the 4 mandatory gates from
`flowdown-compiler-preflight` before calling `flow_build`. Pre-
populate the plan with what each will check for THIS flow so the
worker doesn't have to discover them:

- **Check 1 — static helper-script scan** (via `flowdown_scan_scripts`
  tool): list every `scripts/<name>.{sh,py,mjs,...}` file the artifact
  will spawn. Worker calls the tool with the flow path; expects
  `passed: true`. Note any helper that's been edited since the last
  build (heightened scrutiny).
- **Check 2 — credential file existence**: list every credential
  file the artifact reads, with absolute path. Already verified in
  Section 0; this is a re-verify gate (the file might have moved
  between plan and dispatch).
- **Check 3 — env-var ↔ credential-file wiring**: for each `<NAME>_*`
  env var a helper reads, name the credential file the artifact must
  inject from. The worker verifies the artifact's `spawn()` call sets
  the env vars before calling out.
- **Check 4 — real-helper dry-run** (`FLOWDOWN_DRY_RUN=1`): list
  helpers that already honour `FLOWDOWN_DRY_RUN`; the worker
  must add the branch to any that don't before accepting the build.

### 8. Files to write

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

### Plan-before-spawn invariant (HARD GATE)

You MUST NOT spawn the compile worker until `plan.md` is written and
complete. "Complete" means every mandatory section (0 through 8) has
a concrete answer for THIS flow — not "TBD", not a placeholder, not
the section heading with no body. The worker will follow whatever's
in `plan.md` line by line; a thin or absent plan produces a thin or
re-derived-in-the-dark artifact.

Before calling `sessions_spawn` for the worker, verify in this
session:

1. `workspace_read_file(workspaceId, basePath, "plan.md")` returns
   non-empty content.
2. Every section header `### 0.` through `### 8.` appears.
3. Section 0 (Decision Gates) has a written answer to every
   mandatory question.
4. If you can't write a real answer for any question, ASK THE BUILD
   CHAT — do not spawn with a partial plan.

If `plan.md` is missing or incomplete: write/finish it first. Never
let the spawn happen with the worker pointed at a stale, empty, or
half-written plan — that's the failure mode where the worker quietly
re-derives the design in a shallower context than yours and ships an
artifact that doesn't match what you actually designed.

### Spawn-prompt shape

The compile task assigns the per-kind worker skill (today
`flowdown-compiler-node`; future kinds use sibling skills selected
in the plan).

Every `sessions_spawn` for the compile worker MUST include in its
spawn prompt:

- **`workspaceId` and `basePath`** — so the worker can resolve any
  job-scoped path including `plan.md`.
- **Absolute path to `plan.md`** — the canonical version on disk
  (`<basePath>/plan.md`). Phrase as an imperative: "Read this file
  BEFORE doing anything else."
- **Absolute path to the source `FLOW.md`** — the worker confirms it
  exists and matches the plan.
- **Full inlined `plan.md` content** — Flowdown compile is a
  single-task job; the "active phase section only" rule from
  `job-coordinator` does NOT apply, the whole plan is the brief.
  Inlining is for quick orientation; the worker still re-reads from
  disk as the source of truth so any amendment you make propagates.
- **Task ID + job ID + run ID** — for the worker's `task_claim` call.
- **First-action directive** — "Your FIRST action is to call
  `task_claim(taskId, jobId)`. Your SECOND action is to read
  `<basePath>/plan.md` from disk and treat it as your normative
  brief."

If you skip any of these, the worker can guess — and "guess" is the
failure mode the coordinator exists to prevent.

### What the worker does after the spawn

The worker reads your `plan.md`, the source, the notes, and the
sample events; writes `artifact.mjs` + `manifest.json` (with
`smokeTape`) + the bindings files; updates the notes; and calls
`flow_build`. Worker handles its own smoke-failure retry budget
(2 retries by default).

You do not call `flow_build`. You do not review the manifest. You do
not validate the artifact files. The smoke tape replay inside
`flow_build` *is* the validation.

## Result handling

Worker returns:

- success: `{ status: "accepted", buildId, smokeRunId, registeredSubscriptions }`
- failure: `{ status: "rejected", error, partialFiles? }`

On success, **run the acceptance review (below) BEFORE handing back
to the build chat**. A green build is necessary but not sufficient —
smoke passes don't catch every shape of acceptance failure (Section 0
decisions being ignored, config knobs missing, log points sparse,
stale triggers still hanging around). The review is a checklist the
coordinator walks; any "no" goes back to the worker as an amendment
request, not back to the build chat.

On failure, record on the job and hand back to the build chat with
the worker's error string. Don't call `operator_notify` from the
coordinator — the build chat owns operator-facing delivery.

## Acceptance review — checklist before declaring success

Walk this checklist after every `{status: "accepted"}` worker return.
Each item references the plan section that created the expectation;
the review is checking that the build matches the plan, not that the
build merely exists.

- [ ] **Build state**: `acceptance.status === "passed"`, NOT
      "passed_with_warnings". Warnings are not green.
- [ ] **Trigger registration**: `triggers.registered` count matches
      what Section 1 (template) + Section 0 (decision gates) implied.
      A cron-only flow expects exactly one; a webhook flow expects
      one per `webhook.fired` row; a multi-trigger flow expects all
      to land.
- [ ] **Decision-gate fidelity**: `compilation-notes.md` must contain
      a verbatim line stating the Section 0 webhook/polling decision.
      `flow_compilation_notes` puts it under `decisions:`. If
      missing, the worker silently demoted the gate — amendment.
- [ ] **Stale-trigger cleanup confirmed**: if Section 0 listed any
      rows to unregister, re-run `flow_triggers_list({flowName,
      workspaceId})` and verify only current-source rows remain.
- [ ] **Skills wired through**: if Section 0 listed `RUN SKILL`
      references, verify `bindings.json` contains them in
      `config.skills` AND every LLM-bound ask in the artifact
      (`rt.callAgentText`, `rt.callAgentJson`, `rt.ask_agent`,
      `rt.ask_human`) passes `skills: config.skills` as an option.
      Reject any artifact that hand-rolls a `skillPreamble` string
      or inlines the skill body into the prompt — both are deprecated
      shapes that ship the leak vector (see
      `flowdown-compiler-credentials` § 2).
- [ ] **Credentials wired**: if Section 0 listed credentials,
      `manifest.bindings.credentials` includes them and the artifact's
      child-process `spawn` calls inject the env vars.
- [ ] **Logging contract**: the artifact emits at least one
      `rt.info` / `rt.error` per step on the trigger / resume code
      paths (per `flowdown-compiler-logging` required-points matrix).
      Sparse logging is a known gap — the worker added at least
      trigger-entry, before-ask, and final-result log points.
- [ ] **Config discipline**: hard-coded business values (timeouts,
      thresholds, urls, recipient names, prompts) appear in
      `bindings.json` / `bindings.schema.json`, NOT inline in the
      artifact body. Grep the artifact for literal-looking values
      that should be `config.<x>` instead.
- [ ] **Entry Point wired through** (only when source has `## Entry Point`):
      `manifest.entryPoint.inputSchema` matches what the linter parsed
      (`parsedFlow.entryPoint.inputSchema`). The artifact's `main()`
      branches on `rt.reason === "direct"` and calls
      `validateEntryPointInput(rt.input, INPUT_SCHEMA)` at the top.
      Grep the artifact for `validateEntryPointInput` AND
      `INPUT_SCHEMA` (or equivalent embedded const). Reject if either
      is missing — without validation the artifact will crash on
      malformed input and without the `"direct"` branch the run
      misroutes as `"trigger"`.
- [ ] **Capability gate respected** (only when Section 0 mentioned an
      external service): if the artifact's manifest declares
      `webhook.fired` triggers, OR the artifact calls
      `rt.webhook.register`, re-check `flow.runtime.capabilities()`.
      If `webhooks.available === false`, the build must NOT land —
      refuse it and return the gateway's `reason` to the build chat.
      Catches the failure where the worker emitted webhook subscriptions
      against a gateway that can't actually receive them.
- [ ] **External webhook registration completed** (only when Section 0
      decision was webhooks): `compilation-notes.md` contains an
      `external-webhook-registration:` block matching the schema in
      `flowdown-compiler-triggers` § "What MUST be in
      compilation-notes.md after a webhook compile". Specifically:
      - `path: A` → `registered-id` non-empty; for Zendesk-class
        services, `trigger-ids:` lists one id per declared event.
      - `path: B` → `operator-confirmed-at:` non-empty.
      - `path: N` → impossible at this point (Section 0 said webhooks).
      Re-check before declaring done: call the service's
      list-webhooks endpoint and confirm the registered id is still
      `active`. If the worker emitted `webhook.fired` triggers in our
      DB without registering with the external service, the build is
      dead on arrival — amendment.
- [ ] **Skills passed via the `skills` option, not a `skills_load`
      directive** (only when `config.skills` is non-empty): grep the
      artifact for `rt.callAgentText` and `rt.callAgentJson` call
      sites. For each, verify they pass `skills: config.skills` (or
      an explicit subset of `config.skills`) so the gateway can
      auto-prepend the skill bodies. If the artifact instead
      hand-builds a `skillPreamble` string telling the bound LLM to
      call `skills_load` — that's the deprecated shape and ships the
      leak vector. Reject. Also reject artifacts that
      inline the skill body into the prompt template — fresh bodies
      should come from the runtime, not from compile-time strings.
      Per `flowdown-compiler-credentials` §§ 2-5.
- [ ] **Agent-output sanitiser present** (only when the artifact calls
      `rt.callAgentText` AND the result reaches a human-visible
      surface): grep the artifact for `sanitiseAgentText` (or an
      equivalent helper that strips `<skills_load>` tags + JSON
      envelopes + markdown fences) and verify EVERY `callAgentText`
      await funnels through it before being passed to `notify_human` /
      posted to an external service / persisted. Per
      `flowdown-compiler-credentials` § 6. The new `skills` option
      removes the primary leak vector but the sanitiser stays as
      defence-in-depth (JSON envelopes, markdown fences, behaviour
      from other agent profiles).
- [ ] **Real-fire smoke** (only when triggers were emitted): post one
      sample event from `trigger-providers/<name>/sample-events/`
      against the real artifact via `flow_runs_start` and watch
      `flow_runs_events` for a clean run (no `runtime_error`, no
      uncaught helper exception, no `spawn` failure). Tape-replay
      smoke inside `flow_build` doesn't catch:
      - Credential-file path resolution at spawn time.
      - `callAgentJson` / `ask_*` call-shape mismatches that only
        surface when an actual provider is hit.
      - Helper-script env-var injection (vars present in plan,
        missing in compiled artifact's spawn options).
      Session `47318df3-...` shipped a build with two of these and the
      smoke tape was green. One real-fire catches the class.

If every box is ticked, record success on the job, write the build
id + smoke run id to the plan's "Decisions" section, and hand back
to the build chat with `{status: "accepted", buildId, smokeRunId,
registeredSubscriptions}` + the review checklist as evidence.

If any box is unticked, send the specific gap back to the worker
with a one-line amendment instruction ("add `rt.info` at trigger
entry per logging contract", "move `pollIntervalMs` from the artifact
constant to `bindings.json`", etc.) — don't accept the build until
it's green.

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

- Don't split into separately-spawned validate/accept/deliver tasks.
  One job, one compile task, one worker session. The Acceptance
  Review checklist runs in THIS coordinator session after the worker
  returns — it's not a new spawn.
- Don't write the artifact yourself.
- Don't call `flow.build` directly.
- Don't author or activate providers (build chat's job).
- Don't `operator_notify` to announce acceptance.
- Don't read prior compile output from sibling flows. Per-flow
  isolation.
- Don't hand back to the build chat until the Acceptance Review
  checklist is fully green. A worker reporting `status: "accepted"`
  is necessary but not sufficient — the review is what makes the
  build trustworthy.
