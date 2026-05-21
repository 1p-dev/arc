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
  coordinator runs a two-spawn flow: first a plan agent
  (`flowdown-compile-plan` + `flowdown-compiler-architect`) that
  writes `plan.md`, then a compile worker
  (`flowdown-compiler-node`) that reads the plan and produces
  the artifact. You don't write the artifact, you don't call
  `flow.build`.
- When the job returns, tell the operator what changed in their
  world. Plain English, no `flow_build_…` ids.

**You do not author the FLOW.md from this skill.** If the source
doesn't exist yet, or needs heavy rewriting, switch to the
`flowdown` skill and author it there first; come back here when
there's a source to compile. This skill is for compiling an
existing FLOW.md, not for designing one. Authoring + compiling in
the same session burns context and tends to ship un-previewed
source straight into a doomed compile job.

## Goal

Get the operator to a working flow. They might not know what
"compiling" means, what an account credential is, or how programs
talk to each other. Walk them through it. The path is: pre-flight in
this chat → spawn a coordinator job → report the result back. Expect
back-and-forth in pre-flight; that's the work.

## Path — strict order, no skipping ahead

Each step is a gate: do not begin step N until step N-1 is complete.
The whole sequence runs in THIS chat before any coordinator job
exists. Spawning the coordinator with gaps in steps 1-6 produces a
doomed compile (the coordinator can't fix what's not wired)

### Step 1 — Load all the tools you'll need (BLOCKING)

Call ONCE, up front:

```
tools_load({
  toolsets: ["job-admin"],
  names: ["flowdown_lint", "workspace_list", "workspace_read_file",
          "user_prompt", "contacts_manage", "skills_refresh"],
})
```

Bumps are scarce; if you load tools mid-task they may not appear
in time. If `flowdown_lint`, `job_create`, or `oc_sessions_spawn`
don't show on your tool list after this call, tell the operator the
toolset isn't available this turn and stop — do not improvise with
shell commands.

### Step 2 — Resolve the workspace ID (BLOCKING)

Call `workspace_list({})` and pick the operator's main workspace.
Use the real UUID. **Never use placeholders like
`00000000-0000-0000-0000-000000000000`** — that's the most common
preflight self-own.

### Step 3 — Read the source (BLOCKING)

If the FLOW.md exists: `workspace_read_file` it. If it doesn't yet
exist: stop here, you're not at compile time, you're at design
time — route to the `flowdown` skill to author the source first.

Enumerate every concrete dependency the artifact will need: external
accounts (Gmail, Telegram, Zendesk, …), credentials, named business
phrases, named contacts, schedules, recipients, automation toggles.
Write the list as plain text — you'll walk it in step 5.

If the source has a `## Entry Point` section, the flow is
direct-callable — surface this to the operator in plain English so
they know how the flow will be invoked. Example:

> *"Once compiled, this flow will be callable as
> `flow_runs_start('group-meeting-scheduler', { meetingTitle, durationMins, invitees, dateRange })`.
> You'll also be able to start it from the chat by name."*

This is the operator's confirmation that the entry-point shape
matches what they expect. If they wanted different args, fix the
source in `flowdown` BEFORE proceeding to Step 4.

### Step 4 — Inventory existing state (BLOCKING)

For each dependency from step 3, check in order:

1. source-adjacent `compilation-notes.md` (prior decisions live here)
2. `flow.providers.list({workspaceId})` — for the channels and
   external sources (also workspace `*` for channel adapters)
3. credential files at `<workspace>/config/credentials/<service>.json`
4. contacts directory via `flow.runtime.contacts.primary` /
   `flow.runtime.contacts.find` — primary operator in `list_main`,
   named contacts the FLOW.md mentions, plus any list the flow is
   wired to (`bindings.listId` or a `contactListId` Entry Point
   arg). For contact CRUD load the
   [[contacts-manage]] skill — it has the batch-paste-and-add
   recipe (dedup, cohort-list suggestion, channel attachment) that
   handles the common "operator pastes a list of attendees" case.
   Read [[contacts-system]] first for the mental model.
5. skills the FLOW.md references via `**RUN SKILL:**` — present in
   the workspace skills dir or global catalogue?
6. existing flow config / accepted build manifest in this workspace
7. operator's prior instructions in this chat

Output a single "have X / missing Y" summary to yourself (do not yet
show the operator).

### Step 5 — Close every gap, in this chat, before moving on (BLOCKING)

| Gap | Action |
|---|---|
| **Missing connection** — provider/credential not set up | Run the `provider-setup` ritual IN THIS CHAT. The setup is the action; do not defer it to the coordinator. |
| **Missing contact** — primary operator absent, or a named contact missing | Load [[contacts-manage]] and use `contacts_manage` / `contact_lists_manage` IN THIS CHAT. For a single missing contact, one short question per missing channel then add. For a batch ("here are the 12 attendees"), follow the "Batch add" recipe in `contacts-manage` — parse, dedup against the chosen list, surface collisions, confirm summary, write. If the cohort is bounded (event / project / customer / campaign), suggest a new list per the "Recommending a new list" section rather than dumping into `list_main`. |
| **Missing skill** — `RUN SKILL:` target not in catalogue | `skills_refresh`. If still missing, install the skill (workspace skills dir) before continuing. |
| **Operator choice** — business decision (which Gmail, what schedule, what threshold) | One `user_prompt` question per gap. Plain English. Persist answer to `compilation-notes.md` BEFORE moving on. |

Do NOT proceed to step 6 with any gap still open. Doomed compile
jobs are the #1 cost of skipping this.

Not gaps (false positives — don't waste a round-trip):

- Outbound on a configured channel-message provider (`channel_send`
  uses it; `flow.providers.list` shows it).
- `operator_notify` routes — already wired via the contacts directory.
- Runtime read verbs (`rt.state.*`, `rt.contacts.*`, etc.) — see
  `flowdown-tools`.

### Step 6 — Lint the FLOW.md (BLOCKING)

Call `flowdown_lint({ path })`. Treat the result as authoritative.

- `ok: true` → continue to step 7.
- `ok: false` → fix against reported errors (route to `flowdown`
  skill if structural), then re-lint. ONE call per re-lint, NOT
  three in parallel.
- Tool can't be invoked → stop, tell the operator the linter is
  unavailable, do NOT show the file as ready, do NOT do a
  "manual structural pass".

Warnings: `flowdown_lint` is a gateway tool, not a shell binary —
no `flowdown lint`. Your prose read is not a substitute (it checks
Y7, R2, R6, R7, K1, K2, C2 rules that prose-eye misses).

### Step 7 — Persist the chat-side decisions to `compilation-notes.md`

`compilation-notes.md` is the right place for per-flow durable
facts (operator decisions, provider choices, contact wirings).
`save_memory` is for cross-flow durable facts that apply beyond
this one compile. Neither is for your own mid-task working notes
— those stay in your reasoning, not in either store. See
`flowdown` skill § "save_memory discipline".



Append (or create) `<flow-dir>/compilation-notes.md` with:

```yaml
origin:
  chat_session_id: <this session id, from your runtime context>
  chat_url: https://<host>/chat/agent/<agentId>/<topic>/<sessionId>
  operator: <operator name or id>
  created_at: <ISO timestamp>

decisions:
  - <plain-English heading>: <operator's wording>
  # one entry per operator-choice question answered above

# Only if the source has a `## Entry Point` section
entry-point:
  example-call: <the > Example call: line from the source, verbatim>
  args:
    - meetingTitle (string, required)
    - durationMins (number, default 60)
    - invitees (array, required)
    # one bullet per arg, mirroring the source
```

This is the breadcrumb back to the design conversation. When the
flow misbehaves three months from now, the next agent walks from
the flow dir → `compilation-notes.md` → chat URL → full design
context. Without it, the only trail is git blame on FLOW.md, which
doesn't carry the why.

For new compiles, also persist:
- credentials at `<workspace>/config/credentials/<service>.json`
  (never echo, never log)
- provider settings at `trigger-providers/<name>/PROVIDER.md`

### Step 8 — Spawn the compile job

Only now. Two rules before you call `oc_sessions_spawn`:

- **If you looped back to Step 5 to close a gap mid-sequence,
  re-run Step 4 inventory before spawning.** A fix in one place
  can change the inventory (a freshly-added skill flips a `RUN
  SKILL:` from missing to present; a freshly-saved credential
  changes the credentials check). Spawning against a stale
  inventory is how you ship the same doomed compile twice.
- **Recompile-after-setup-fix = REUSE the prior compile job.**
  Adding a missing skill, dropping a credential file, or wiring
  a provider doesn't change the artifact shape — it changes the
  environment around it. The fresh-vs-reuse table below covers
  the full rules; the short version is: if the FLOW.md itself
  didn't change, reuse the open job. A "Retry" job for a setup
  fix is almost always wrong.

See "Spawning the compile job" below for the full fresh-vs-reuse
rules and the spawn-prompt shape.

### Step 9 — Wait for the coordinator, deliver in plain English

When the coordinator returns, translate `{status, buildId, ...}`
into operator language. No `flow_build_...` ids in the message;
say what changed in their world.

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
- **Recompile after a setup fix** — you installed a missing skill /
  added a credential file / wired a provider, and the FLOW.md
  itself didn't change. The previous coordinator's plan is still
  valid; only the environment around it changed. Reuse.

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

### `[Internal task completion event]` is a HINT — verify before reacting

OpenClaw fires a `[Internal task completion event] source: subagent
... status: completed successfully` message to you EVERY time a
subagent's run ends — including intermediate run-ends that aren't
real task completion (the model finished a turn with no follow-up
tool call, a tools_load auto-bump that the suppression patch missed,
a turn-budget end mid-thinking, etc.). **Do NOT treat this announce
as authoritative.** It is at best a hint that the child session
emitted a run-end event.

Before reacting (re-spawning, marking the job done, telling the
operator "coordinator finished"), verify the actual job state:

```
job_status({jobId})
// → check tasks[].status
//   - if any task is still 'claimed' or 'active', the announce is a
//     false positive — keep waiting, do NOT respawn
//   - if all tasks are 'done'/'failed', the announce reflects reality
//     — surface the result to the operator
```

**Never re-spawn the same `childSessionKey` based on a single
announce.** The child's session is the same; oc_sessions_spawn with
the same sessionKey just queues another run on top, which the LLM
sees as an interrupting prompt. If verification shows the task is
still claimed, wait — the announce is noise. The child is mid-flow
and will fire another announce when it actually completes.

This bites every spawning agent (main, coordinator, specialist
coordinators), not just compile chats. The same rule applies in
`job-coordinator` and `flowdown-compile-coordinator` when they
spawn workers. Source-side suppression of intermediate announces
is risky (impacts the rest of the platform), so the agent-side
verify-then-act rule is the durable fix.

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
      No hand-rolled `skillPreamble` (deprecated).
- Spawn two downstream agents in order, per
  `flowdown-compile-coordinator` § "Spawn 1" and § "Spawn 2":
    1. **Plan agent** — agentId "flowdown-compiler", loads
       `flowdown-compile-plan` (which loads `flowdown-compiler-architect`),
       does full discovery, writes `<basePath>/plan.md`, `task_complete`.
    2. **Compile worker** — agentId "flowdown-compiler", loads
       `flowdown-compiler-node`, reads `plan.md`, writes the
       artifact + manifest + bindings, calls `flow_build`,
       `task_complete`.
  Between the two, run the verify-the-plan HARD GATE (plan.md
  exists, all sections present, no `awaiting_operator`). Do NOT
  collapse the two spawns into one — the plan agent runs in wide
  context for discovery, the compile worker runs in fresh narrow
  context for execution.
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
