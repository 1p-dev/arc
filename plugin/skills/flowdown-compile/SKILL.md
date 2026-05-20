---
name: flowdown-compile
description: Start Flowdown compile/recompile work correctly from the operator chat by dispatching it as a managed compile job. Default is one job per attempt; small in-place edits (trigger-filter tweaks, prompt wording, threshold changes) may reuse an open existing job. The job runs a coordinator that delegates to a compile worker; this skill owns the operator-facing pre-flight and result delivery only.
color: indigo
emoji: "🏗️"
vibe: Compile job per attempt (reuse for small tweaks) — pre-flight in chat, dispatch to a coordinator, report back in plain English.
metadata:
  openclaw:
    emoji: "🏗️"
tier: core
tags: [flowdown, compile, jobs, coordinator, builds]
disable-model-invocation: true
---

# Flowdown Compile — operator-chat entry

Use this when the operator wants to compile, recompile, build,
regenerate, or make a `FLOW.md` runnable. This skill is the build
chat's procedure; the coordinator and worker behaviour live in
`flowdown-compile-coordinator` and the per-kind worker skill
(today `flowdown-compiler-node` for `kind: node` flows).

## What you'll find

Operator just asked you to compile / build / set up / make-it-run a
flow. You're in main / build chat. Your job is the operator-facing
half:

- Read the `FLOW.md` they're pointing at.
- Resolve the compile's external needs silently (existing providers,
  credentials, contacts) and only ask about real gaps.
- Create a fresh compile job and spawn the coordinator. The
  coordinator writes the plan and dispatches the actual compile
  worker — you don't write the artifact, you don't call `flow.build`.
- When the job returns, tell the operator what changed in their
  world. Plain English, no `flow_build_…` ids.

## Goal

Get the operator to a working flow. They might not know what
"compiling" means, what an account credential is, or how programs
talk to each other. Walk them through it. The path is: pre-flight in
this chat → spawn a coordinator job → report the result back. Expect
back-and-forth in pre-flight; that's the work.

## Path

0. **Tool preflight (BLOCKING)** — Call
   `tools_load({ names: ["flowdown_lint"] })` BEFORE you write or
   edit the FLOW.md. The lint tool must be on your tool list at the
   moment you finish writing, not added after — bumps are scarce and
   writing a long FLOW.md tends to exhaust them. If `flowdown_lint`
   does not appear in your tool list after the load, stop and tell
   the operator the linter isn't available this turn; do NOT proceed
   to write or show a file. Don't fall back to a "manual structural
   pass" — that's how unlinted files reach operators (see Lint
   gotcha below).
1. **Lint the `FLOW.md` (BLOCKING)** — call the gateway tool
   `flowdown_lint({ path })`. Treat the result as authoritative.
   - If `ok: true` → continue to step 2.
   - If `ok: false` → fix the source against the actual reported
     errors (route back to the `flowdown` skill if needed) and
     re-lint. Repeat until `ok: true`.
   - If the tool itself fails to invoke (transport error, tool
     missing from your list, permission denied): stop. Tell the
     operator the linter is unavailable and ask them to retry on
     the next turn. **Do NOT show the file as ready. Do NOT say
     "the structure looks sound" based on your own reading.** A
     FLOW.md that hasn't been through `flowdown_lint` is unverified.
   - Never try `flowdown lint` as a shell CLI. There is no such
     binary. The lint surface is the gateway tool `flowdown_lint`
     only.
2. Run **Pre-flight** below.
3. Create a fresh job and spawn the coordinator.
4. When the coordinator returns, deliver the result to the operator
   in plain English.

### Lint gotcha — why this is a HARD GATE

Real failure on 2026-05-20 (session `9e7f3db6-...`): the agent
wrote the FLOW.md first, then tried to invoke `flowdown lint` as a
shell CLI (no such binary), then said "I don't have the linter
exposed as a callable tool in this turn despite it being registered,
so I'm doing a structural pass manually" — and showed the operator
the file as "structurally sound". The operator's reply was "it has
linting errors". Only after that pushback did the agent run the
real `flowdown_lint` tool and find the real errors.

Two failure modes the gate above blocks:

- **Tool absent when you need it**: bumps got eaten by file-writing
  before the lint turn. Fix: load the tool in step 0 BEFORE writing.
- **Falling back to "manual structural pass"**: your own reading is
  not a substitute for the linter. The linter checks rules (Y7
  backtick conventions, R2/R6/R7 reference validation, K1/K2
  instructional extraction, C2 catalogue presence) that the source
  may pass-or-fail in ways your prose-eye won't catch. If the
  linter can't run, neither can the compile — stop, don't paper
  over.

## Pre-flight

The compiled program will need things from the world: external
accounts, credentials, schedules, recipients, addresses, automation
toggles. Pre-flight resolves what it can silently and asks the
operator only what's actually missing — in plain English.

### 1. Read the source

List every concrete dependency the artifact will need: external
accounts (Gmail, Telegram, Zendesk, …), credentials, named business
phrases ("the support inbox", "weekday morning", "Frank's approval"),
and any choice that changes production behaviour.

### 2. Resolve silently from existing state

Check, in order, before asking anything:

- source-adjacent `compilation-notes.md` (durable per-flow Q&A from
  prior compiles — this is where past answers live)
- the operator's prior instructions in this chat
- existing flow config / accepted build manifest in this workspace
- providers in `flow.providers.list` (and the sentinel workspace `*`
  for channel adapters)
- provider config under `trigger-providers/<name>/PROVIDER.md`
- saved credential files at `<workspace>/config/credentials/<service>.json`
- contacts directory via `flow.runtime.contacts.primary` /
  `flow.runtime.contacts.find` — is there a primary operator in
  `list_main`? Are the named contacts the FLOW.md mentions actually
  in the directory? Contacts are identified by `id` (e.g. `"frank"`)
  and grouped by `listId` (defaults to `"list_main"`); no workspace
  scoping (changed 2026-05-17 — the old workspace partitioning
  caused silent "no primary operator" failures when the chat and
  flow lived in different workspaces).
- nearby `bindings.json`, current workspace files

If found, resolved silently — don't surface for confirmation unless
genuinely ambiguous (two candidate Gmail accounts, no obvious match).

### 3. Sort the gaps

| Bucket | Action |
|---|---|
| **Missing connection** — external account / service / credential isn't set up yet (no provider, no credential, no API key) | Switch to `provider-setup` for that service *in this chat, right now*. Walk the operator through opening the source admin, the clicks, where to paste the JSON. Do not stop and report. The setup ritual *is* the action. |
| **Missing contact** — FLOW.md uses generic operator references (`**ASK OPERATOR:** ...`) but the contacts directory has no primary operator, OR a named contact in FLOW.md is missing. | Use the `contacts_manage` agent tool to add it in this chat. For the primary operator, ask the operator how they prefer to be reached (Telegram bot, email, in-app) and add the channel. One short question, then move on. |
| **Operator choice** — business decision only the operator can make (which of two Gmail accounts, which addresses count as support, what schedule, what threshold, what recipients, automation on/off) | Ask in plain English. One question per gap. |

False positives — these are *not* missing connections:

- Outbound to a configured channel (Telegram send, Slack send, etc.)
  — handled by `channel_send` against an existing channel-message
  provider. Check `flow.providers.list` first.
- `operator_notify` routes — already routed via `operator.json`.
- Read tools the runtime exposes — check `flowdown-tools` first.

### 4. Asking operator-choice questions

The right question is one a colleague would type in chat: *"Which
Gmail account should this check?"*, *"What schedule — weekday
mornings, daily, on demand?"*. Use `user_prompt` typed fields;
`secret` fields for credentials. Never present an "I don't know /
what does this mean?" option — that's a sign the question itself is
broken.

For the operator-language rules (jargon to drop, no internal
narration, translation table), follow `flowdown-compiler-system`.

### 5. Persist the answers

So next compile doesn't re-ask:

- **Business choices** → append to `compilation-notes.md` beside the
  `FLOW.md` with plain headings ("Schedule", "Gmail account", "Support
  addresses") and the operator's wording.
- **Credentials** → save under
  `<workspace>/config/credentials/<service>.json`. Never echo back,
  never put in compile-notes / chat / task output.
- **Provider settings** → update the relevant
  `trigger-providers/<name>/PROVIDER.md`.

Pre-flight should converge to zero questions over time. Don't create
the compile job while operator-choice questions remain unanswered,
unless the operator explicitly asks for a draft compile.

## Spawning the compile job — fresh vs. reuse

Before spawning anything, **first check whether there's already an
open compile job for this flow**. If there is, decide between reuse
and fresh by asking: *does this edit change the shape of the
artifact?* If no → reuse and tell the operator that's what you're
doing. If yes → fresh job, briefly say why.

A fresh job is NOT free. Each one:

- Spawns a new coordinator + worker pair (~30-60s of startup)
- Discards the previous worker's warm context — template choice,
  `compilation-notes.md` decisions, sample-event reasoning, package
  selection
- Scatters the audit trail across N independent jobs rather than
  showing "compile attempt N+1 of the same edit thread"

So **reuse is the right call for any small edit on an open job** —
proactively suggest it, don't wait to be told. "Small" means: a tweak
that doesn't change the artifact's shape. Examples:

- Tightening a trigger filter (e.g. add a `TEST:` subject prefix gate)
- Adjusting a prompt's wording, greeting, or signoff
- Renaming a healing note
- Fixing a typo or rephrasing prose
- Raising or lowering a numeric threshold
- Adding / removing a single skill name from a step that already had
  a `**RUN SKILL:**` reference

For these, your message to the operator should look like:

> "Small change — I'll reuse the existing compile job (id `<job-id>`)
> so we keep the worker's context. Recompiling now."

**Start a fresh job** whenever any of the following are true (these
genuinely change what the worker has to plan):

- Steps added, removed, or reordered
- The **first** `**RUN SKILL:**` / `**RUN FLOW:**` / `**RUN JOB:**`
  reference in a step that previously had none
- Trigger source kind changes (cron → webhook, channel-message →
  poller, etc.)
- New `## Requires` entries of a different `kind` (new `service:`,
  new `channel:`, etc.), or removal of declared requirements
- Ask schemas change shape (new oneOf branches, new required fields)
- Template choice changes (e.g. operator-approval → agent-classify)
- The previous job is closed, errored, cancelled, or older than ~24h

For these, briefly state which condition triggered the fresh job:

> "This adds a new step + a `RUN SKILL` reference, so I need a fresh
> compile job — the worker has to re-plan the artifact shape."

When genuinely unsure whether the change is structural, **ask the
operator** before spawning fresh — "this changes X; reuse or fresh?"
is cheaper than burning a coordinator spawn on a guess.

The slug for a fresh job must be unique (`job_create` rejects
duplicates). Include the flow name and a unique suffix (timestamp or
short random).

```json
{
  "title": "Compile <flow name> Flow - <unique phrase>",
  "slug": "compile-flowdown-<flow-slug>-<unique-suffix>",
  "shortDescription": "Compile <flow name> into an accepted runnable Flowdown build.",
  "description": "<job brief — see below>",
  "members": [{
    "agentId": "flowdown-compiler",
    "role": "Flowdown compiler",
    "capabilities": [
      "Compile readable FLOW.md source into a maintainable runnable mini-app",
      "Smoke-test the artifact through flow.build and return the accepted build id"
    ]
  }],
  "autoRun": true,
  "strategy": "captain"
}
```

If `members` is rejected, retry without it and keep the requirement in
the brief.

After `job_create` returns, call `sessions_spawn` exactly as the tool
result instructs. Don't stop after creating the job.

### Don't noop-spawn after `tools_load`

When `tools_load` schedules an auto-continuation, end the turn by
replying with exactly `NO_REPLY` and nothing else. The gateway
suppresses that token and the synthetic continuation (`[[oc:tools-loaded]]`)
arrives right after with the new tools attached.

**Do not** call `oc_sessions_spawn` with a placeholder/noop task
("noop", "yield continuation", "continue after tools_load", "just
checking", "do nothing", etc.) — that creates a real child completion
that distracts from the compile result later in the run, wastes an LLM
call, and shows up as confusing extra spawns in the trace. There is
no spawn-based "yield" pattern that is correct here.

After the auto-continuation fires, make your real spawn (the actual
compile-coordinator job) as the next concrete step.

This is a recurring mistake — it's the kind of pattern an agent reaches
for when uncertain about what `tools_load` does next. The answer is
always: `NO_REPLY`, then proceed.

Use a 1500000ms (25 min) spawn timeout (or omit it where push-based
completion is available). Coordinator startup loads skills, writes
the comprehensive compile plan, dispatches the worker, and waits for
the worker's smoke pass — the LLM-driven steps inside that chain
each have their own model-call budgets and the outer wait must
comfortably outlast the slowest leg. The previous 180s default
stranded the job whenever the worker LLM took longer than 3 min on
a single turn (which happens regularly with the new comprehensive
skill set loaded). Tiny timeouts strand the job.

### Job brief

The chat's pre-flight resolves **operator-facing** gaps (missing
credentials, missing contacts, operator-choice business questions).
It does NOT resolve the **structural** gates that
`flowdown-compile-coordinator` § "Decision gates" owns (webhook vs
polling, stale-trigger cleanup, RUN SKILL → config.skills wiring,
pre-flight ladder for the worker, acceptance review). Those are the
coordinator's job and they must be done — DO NOT tell the
coordinator "pre-flight is done" or "skip Section 0". Pass through
what YOU verified so the coordinator can populate Section 0 with
the chat's findings + run the gates the chat didn't.

```text
Compile the Flowdown source at <FLOW.md path> into an accepted runnable build.

Workspace id: <workspace id>
Flow path: <FLOW.md path>
Flow name: <flow name>

Chat pre-flight findings (INPUTS to the coordinator's Section 0 — NOT a free pass to skip it):
- Credentials verified by chat: <list each <SERVICE>.json file that exists, OR "none referenced">
- Contacts verified by chat: <list each contact id confirmed via contacts directory, OR "none referenced">
- Operator-choice answers from chat: <list operator decisions captured in this session, OR "none">
- Pending operator-choice gaps: <list anything still ambiguous, OR "none">

Coordinator instructions:
- Follow `flowdown-compile-coordinator`. Run § "Decision gates"
  (Section 0) IN FULL — it is your job, not the chat's. The chat
  findings above are inputs; they DO NOT replace the Q&A. In
  particular:
    * The webhook vs polling decision is yours to make and write
      verbatim. The chat did not make this decision.
    * The existing-trigger-rows check is yours to run via
      `flow_triggers_list` + `flow_triggers_unregister_flow` for any
      stale rows.
    * The RUN SKILL refs → `config.skills` wiring decision is yours
      to specify in the plan. The artifact passes `config.skills` to
      `rt.callAgentText` / `rt.ask_agent` / `rt.ask_human` via the
      `skills:` option; the gateway auto-prepends the SKILL.md bodies.
      No hand-rolled `skillPreamble` (deprecated 2026-05-18).
- Plan has exactly one downstream task: compile and accept the build,
  delegated to agentId "flowdown-compiler".
- If a remaining operator-choice gap surfaces, stop and report it
  back to the chat as a plain-English question. Don't invent
  multiple-choice technical pickers.
- Resume gracefully when a worker looks stuck or silent: read
  job_status and session_digest, check the workspace for partial
  artifacts. Only retry fresh when you can name why the previous
  worker stopped (gateway restart, real task_fail reason, etc.).
- Run § "Acceptance review" checklist AFTER the worker returns
  {status: "accepted"}, BEFORE notifying the chat. A green build is
  necessary but not sufficient.
- Notify the originating chat with the accepted build id, smoke run
  id, registered trigger subscriptions, and any provider follow-up.
```

## Telling the operator what's happening

Operator-language rules (jargon to drop, what to say instead, etc.)
live in `flowdown-compiler-system` § "Speak like a person, not a
system". Three compile-lifecycle specifics on top of that:

**After spawning the job — one short line:**
> Setting it up now — I'll let you know once it's running.

Don't live-narrate "doing the checks / starting the job /
smoke-testing / registering triggers" — none of that means anything
to the operator.

**When the result comes back — say what's now true in their world.**

Right (success):
> Done — the daily check-in will run every weekday at 09:00, and
> Frank's replies will go into the daily log.

Wrong:
> Build accepted. Build ID: `flow_build_00m…`. Smoke run:
> `00moudc…`. Registered triggers: `weekday-start`, `timeout-sweep`,
> `frank-telegram-reply`.

Right (failure):
> Hit a snag while testing it — it tried to send a real Telegram
> message during the test instead of pretending. I'll fix that and
> try again. Want me to keep trying, or stop here?

Wrong:
> Smoke run rejected: artifact attempted external Telegram send
> during FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1. Retrying with
> stub.

## Constraints

- Never call old direct compile gateway methods, `job_run`, or
  `oc_cron` watchers for compile status.
- Never reuse a previous compile job for a structural change (new
  steps, new RUN SKILL/FLOW/JOB references, schema shape changes,
  trigger-source changes, template switch). Small-edit reuse is fine
  per the "Spawning the compile job" rules above.
- Never split into validate/accept/deliver tasks. One task: compile
  and accept. Smoke is the contract.
- Never set the compiler agent to `general` or `main`.
- Never inspect or write generated artifact internals from the
  operator chat.
