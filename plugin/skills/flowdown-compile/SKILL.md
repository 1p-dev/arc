---
name: flowdown-compile
description: Start Flowdown compile/recompile work correctly from the operator chat by creating a fresh managed compile job for each attempt. The coordinator runs as a single worker that compiles and calls flow.build itself.
color: indigo
emoji: "🏗️"
vibe: One job, one plan, one worker — compile and accept in a single pass.
metadata:
  openclaw:
    emoji: "🏗️"
tier: core
tags: [flowdown, compile, jobs, coordinator, builds]
disable-model-invocation: true
---

# Flowdown Compile Entry

Use this skill when the operator asks to compile, recompile, build,
regenerate, test for real, or make a `FLOW.md` runnable.

This is the operator-chat entry point only. It starts a fresh managed
compile job and coordinator run. It does not contain the compiler
procedure itself.

## Rule

The only normal operator-facing compile path is:

1. lint the `FLOW.md`
2. complete the Pre-flight below
3. create a fresh managed compile job for this compile attempt
4. spawn the coordinator session returned for that run
5. the coordinator loads `flowdown-compile-coordinator`, runs preflight
   in its own session, and dispatches **one** compile worker
6. the compile worker uses `flowdown-compiler`, writes
   `artifact.mjs` + `manifest.json` + updated `compilation-notes.md`,
   and calls `flow.build` itself
7. `flow.build` runs a non-destructive smoke and either accepts the
   build (smoke pass) or returns the actual error (smoke fail)
8. the coordinator returns the result to the originating operator chat,
   which delivers it to the operator

There is no separate validation worker. There is no separate acceptance
worker. There is no "validate/accept/deliver" task. Smoke is the
contract; one worker per compile.

Do not start compilation from the operator chat with shell commands,
raw gateway calls, direct compiler sessions, cron watchers, or polling
reminders.

## Preconditions

Before creating the job:

- Identify the workspace id.
- Identify the exact `FLOW.md` path.
- Note whether `compilation-notes.md` exists beside `FLOW.md`; pass that
  fact to the coordinator.
- Complete the Pre-flight below.
- Run `flowdown_lint`. If lint fails, route back to `flowdown` to fix
  the source.
- If the flow still reads like implementation pseudo-code, route back
  to `flowdown`.

If the source file or workspace is unknown, ask for that missing
reference. Do not ask why the operator wants a compile.

## Pre-flight

Pre-flight runs in the main operator chat before creating the compile
job. Its job is to find the things the compiled program will need and,
where the system can't know them, ask the operator in plain English.

### The rule

**Speak the operator's language. Never use implementation jargon when
addressing the operator.**

Words to keep out of operator-facing prompts, labels, and replies (in
this skill *and* in anything the agent says to the chat):

`binding`, `tool binding`, `runtime binding`, `bindings.json`,
`bindings`, `provider id`, `manifestHash`, `event type`, `payload`,
`schema`, `RPC`, `gateway`, `config path`, `credential ref`,
`runtimeCommandContracts`, `workspaceId`, `manifest`, `artifact`,
`sample-events`, `subscription`.

The operator's mental model is products and accounts: "Gmail account",
"the support inbox", "the Telegram bot we use for alerts", "Zendesk".
Use those names. If you don't know what to call something the operator
would recognise, ask yourself what a non-developer business owner would
type.

### Step 1 — Read the source

Read the `FLOW.md` and list every concrete operational dependency the
compiled program will need:

- external systems and accounts (Gmail, Zendesk, Telegram, Slack, S3,
  databases, …)
- credentials, API keys, secrets
- inputs the operator names by phrase ("support inbox", "weekday
  morning", "approved guidance", "ask Frank", "the main Telegram bot")
- any choice that changes what the program does in production
  (schedules, thresholds, recipients, automation toggles, addresses)

### Step 2 — Resolve silently from existing state

For each item, try to find an existing answer in this order before
asking the operator anything. Only what's missing after this step
becomes a question.

- source-adjacent `compilation-notes.md` (durable per-flow Q&A from
  prior compiles — check first, this is where past answers live)
- the operator's prior instructions in this chat
- existing flow config / accepted build manifest in this workspace
- providers in `flow.providers.list` for this workspace (and the
  sentinel workspace `*` for channel adapters)
- provider config under `trigger-providers/<name>/PROVIDER.md`
- saved credential files under
  `<workspace>/config/credentials/<service>.json`
- nearby `bindings.json` (where a previous compile recorded its
  declarations)
- current workspace files generally

If you find a value, treat it as resolved silently. Do not surface it
back to the operator for confirmation unless the value looks stale or
ambiguous (e.g. two candidate Gmail accounts, no single obvious match).

### Step 3 — Categorise what's still missing

After silent resolution, sort the remaining gaps into two buckets:

| Bucket | What it is | How to handle |
|---|---|---|
| **Missing connection** | An external account / service / credential that hasn't been set up yet (no provider, no credential file, no API key) | Switch to `provider-setup` for that service *in this same chat, right now*. Walk the operator through the setup ritual. Do not stop and report. |
| **Operator choice** | A business decision only the operator can make: which account to use when there are several, which addresses count as "support", what schedule, what threshold, what recipient list, automation on/off | Ask in plain English. One question per gap. No multiple-choice fallback that says "I don't know" — if the operator wouldn't recognise the question, the question is wrong. |

Before flagging a "missing connection", verify it really is missing.
Common false positives:

- **Outbound to a configured channel** (Telegram send, Slack send,
  WhatsApp send, email send to a configured channel). These are not
  missing connections — they're handled by `channel_send` against an
  existing channel-message provider. Check `flow.providers.list` for a
  matching `channel-message` provider in `state: "active"`.
- **Operator-notification routes**. `operator_notify` already routes
  via the operator's configured channels in `operator.json`.
- **Read tools the runtime already exposes**. Check the live runtime
  surface in `flowdown-tools` before declaring a tool gap.

If a gap could be either bucket — e.g. "Gmail isn't connected at all"
vs "Gmail is connected but you have two accounts and we don't know
which one" — the first is provider-setup; the second is a single
business question.

**If you have one or more missing connections, do this now. Do not
stop, do not ask the operator whether to proceed, do not list what's
missing as a status update. The "missing connection" path *is* a
ritual you walk the operator through — opening provider-setup and
following its `Tell the operator what to do` step is the action. The
listing-without-acting pattern is exactly what the
"tell, don't ask" rule prohibits.**

Right:
> Easy needs read-only access to your Gmail to count messages. To set
> that up:
> 1. Open https://console.cloud.google.com/apis/credentials in a tab
>    where you're signed in as the account this should read from.
> 2. Click **Create Credentials → Service account**, name it
>    "easy-gmail-reader", and click Done.
> 3. Open the new service account, go to **Keys → Add key → JSON**.
>    Download the file.
> 4. Paste the file contents here when I prompt for it.

Wrong (this is what the agent must not do):
> The compile stopped at preflight. Two real connections are missing:
> Gmail access for <operator-email>, and a Telegram send path.
> Please set them up before I can continue.

### Step 4 — Ask only the operator-choice questions

For each operator-choice gap:

- Ask in business language. The label is the question a colleague would
  type into a chat ("Which Gmail account should this check?", "What
  schedule — weekday mornings, daily, on demand?").
- One question per concept. Don't bundle.
- Free-text or simple value, not a multiple-choice picker that hides
  jargon options. The operator types or picks from real choices (the
  two Gmail accounts they have, the three Telegram chats they use), not
  abstract labels.
- Use `user_prompt` typed fields. Use `secret` fields for API keys,
  tokens, passwords, webhook secrets — never a plain text field.
- Never present an "I don't know / what does this mean?" option. That's
  a sign the question itself is broken.

Good labels:

- "Which Gmail account should this flow check?"
- "What schedule should this run on?"
- "Where should the Telegram summary go?"
- "Should simple replies be sent automatically, or do you want to
  approve each one?"
- "Which addresses count as support emails?"

Bad labels (do not generate these):

- "Which Gmail binding should the flow use?"
- "Which credential reference?"
- "Provide the binding name"
- `supportInbox.value`
- `notificationDestination`
- "What does this mean?" (offered as a choice)

### Step 5 — Persist the answers

Once the operator has answered, write the answers down so the next
compile doesn't re-ask:

- **Business choices and operator decisions** → append to
  `compilation-notes.md` beside the `FLOW.md`. Use plain headings
  ("Schedule", "Gmail account", "Support addresses") and the
  operator's wording. This is the durable record per-flow.
- **Credentials** → save under
  `<workspace>/config/credentials/<service>.json`. Never store secrets
  in `compilation-notes.md`, in the operator chat transcript, in
  `bindings.json`, or in task output. Never echo secrets back.
- **Provider configuration that doesn't already live in
  PROVIDER.md** → update the relevant
  `trigger-providers/<name>/PROVIDER.md` directly.

Pre-flight should converge towards zero questions over time — every
answered question becomes a recorded answer that the next compile
finds in step 2.

Do not create or rerun the compile job while operator-choice questions
are still unanswered, unless the operator explicitly asks for a
draft/demo compile.

### Provider readiness

If the flow's `## Trigger` section refers to an external source,
confirm a matching provider exists and is `active` in this workspace
via `flow.providers.list`. If it's missing or disabled, that's a
"missing connection" — run `provider-setup` before creating the
compile job. The build chat tells the operator the concrete clicks
(open the source's admin, paste the URL, fire one test event); it
does not ask them technical questions about event shapes or payloads.

## Managed Compile Job

Every compile or recompile attempt gets a new job.

Do not reuse compile jobs. Do not put multiple flows into one shared
compile job. Do not call `job_run` for normal Flowdown compile work.
Do not search for a previous compile job to reuse unless the operator
explicitly says "continue this exact job" and gives the job id.

There must be no static key, deterministic key, idempotency key, or
reusable dedupe key for Flowdown compile jobs. Each compile attempt
needs a fresh job id, fresh coordinator session, and fresh
operator-visible result.

`job_create` derives a job slug from the title when no slug is
supplied and rejects duplicate slugs. Flowdown compile titles must
therefore never be a generic reusable title such as
"Compile Flowdown Flow". Include the actual flow name and a short
unique phrase for this attempt, and pass an explicit unique slug. The
slug may use the flow slug plus the current timestamp or a short
random suffix.

Call `job_create` with `autoRun: true` and a single member: the
`flowdown-compiler` agent.

```json
{
  "title": "Compile <flow name> Flow - <short unique phrase>",
  "slug": "compile-flowdown-<flow-slug>-<unique-attempt-suffix>",
  "shortDescription": "Compile <flow name> into an accepted runnable Flowdown build.",
  "description": "<job brief below>",
  "members": [
    {
      "agentId": "flowdown-compiler",
      "role": "Flowdown compiler",
      "capabilities": [
        "Compile readable FLOW.md source into a maintainable runnable mini-app",
        "Smoke-test the artifact through flow.build and return the accepted build id"
      ]
    }
  ],
  "autoRun": true,
  "strategy": "captain"
}
```

If the tool rejects `members`, retry without `members` and keep the
compiler-agent requirement in the job brief.

After `job_create` returns, call `sessions_spawn` exactly as instructed
in the tool result, using the returned coordinator agent, session key,
label, and suggested task. Do not stop after creating the job.

When spawning the coordinator, do not set a tiny timeout such as 5
seconds. Coordinator startup has to load skills, inspect the job, and
write a plan. Use a long enough timeout for startup, normally 180
seconds, or omit the timeout when the tool's push-based completion
mechanism is available.

## Job Brief

The job description must include:

```text
Compile the Flowdown source at <workspace path to FLOW.md> into an accepted runnable build.

Workspace id: <workspace id>
Flow path: <FLOW.md path>
Flow name: <flow name>

Coordinator instructions:
- Read job-coordinator, flow-router, flowdown-tools, flowdown-compile-coordinator, and flowdown-compiler-system before planning.
- Follow flowdown-compile-coordinator exactly.
- The coordinator must do source/preflight and write the plan itself in
  the coordinator session. Do not delegate the setup/plan task to a
  worker.
- The plan has exactly ONE downstream worker task: compile and accept
  the build. The compile worker uses flowdown-compiler, writes
  artifact.mjs + manifest.json + updated compilation-notes.md, and
  calls flow.build itself. flow.build runs a non-destructive smoke and
  either accepts (smoke pass) or returns the actual error (smoke
  fail). There is no separate validation task and no separate
  acceptance task; smoke is the contract.
- The compile worker may retry up to 2 times when smoke fails (rewrite
  the artifact, recall flow.build). After exhausting retries, hand the
  actual error back to the coordinator.
- Preflight must look for source-adjacent compilation-notes.md and
  pass it to the compile worker.
- Provider readiness: confirm any required providers exist and are
  active before dispatching. If a provider is missing or draft, stop
  and return to the originating chat with the missing provider name.
- Delegate the single compile-and-accept work to agentId
  "flowdown-compiler".
- The main chat completed Pre-flight before starting this run. Treat
  any remaining operator-choice gap as a preflight miss: do not
  continue to compile. Report it back to the originating chat as a
  plain-English business question, then pause until it is filled. Do
  not invent technical multiple-choice options.
- If a required value is missing, first infer from existing
  compilation-notes.md, provider config, accepted build, credentials,
  workspace files, and the operator's prior instructions. These run
  in the operator's own environment, so local config can contain the
  values needed for the mini-app.
- If a value is still missing, return it to the originating main chat.
  Pre-flight Q&A is main-chat work, not a notification inbox form. Use
  business labels — never "binding", "credential reference", "provider
  id", or similar implementation jargon in operator-facing text.
- Use secret fields for API keys/tokens. If the operator provides or
  confirms a credential, write the local credential file under
  workspace/config/credentials/<service>.json (or the equivalent
  shared workspace credentials directory) so the artifact reads it
  via fs.readFileSync. Do not print raw secrets in chat, reports,
  logs, compile notes, or task output.
- After the operator answers a Pre-flight question, persist the answer
  so the next compile finds it: business choices into
  compilation-notes.md beside the FLOW.md (plain headings, operator's
  wording); credentials into config/credentials/<service>.json;
  provider settings into the relevant trigger-providers/<name>/PROVIDER.md.
- Do not create cron jobs or scheduled watchers to poll compile
  status.
- If the worker looks stuck, silent, or failed, do not spawn a fresh
  worker straight away. First inspect job_status, treat abrupt ends
  (no task_fail reason, generic timeout, gateway restart) as
  not-real-failures, read session_digest of the prior worker, and
  check the workspace for partial artifacts. Resume the existing
  session when usable work survived; only retry fresh once you can
  name why the previous worker stopped.
- Notify the originating chat with the accepted build id, smoke run
  id, registered trigger subscriptions, and any provider follow-up.
```

## Coordinator Expectations

The coordinator owns the run, but `flowdown-compile-coordinator` owns
the detailed method.

Minimum plan shape:

1. `Source and binding preflight` (coordinator's own session)
2. `Compile and accept the build` (single delegated worker task)

The same compile worker writes the code and calls `flow.build`. The
acceptance gate inside `flow.build` runs the artifact in
non-destructive smoke mode against `manifest.smokeInput`. Clean exit =
build saved + trigger subscriptions registered. Non-zero exit = surface
the actual error; build not saved.

There is no validation worker, no acceptance worker, and no
"validate/accept/deliver" task. Do not split the compile work into
multiple delegated tasks.

## Operator Chat Expectations

After spawning the coordinator, tell the operator:

- the job title or id
- that the compile is now running in the background
- that the coordinator will report back with the build status

Say this in simple language. For example: "I have started the build.
It will write the runnable program, test it once safely, and tell you
whether it is ready." Avoid terms such as artifact, binding, runtime
bridge, payload, schema, grant, manifest, subscription, or RPC unless
the operator asks for implementation detail.

Do not keep polling in the operator chat.

## Do Not

- Do not use `exec` to call old direct compile gateway methods from
  the operator chat.
- Do not create `oc_cron` watchers for compile status.
- Do not use `job_run` for normal Flowdown compile/recompile work.
- Do not add `idempotencyKey`, deterministic keys, static keys, or
  dedupe keys to compile job creation.
- Do not reuse an old Flowdown compile job for a new compile attempt.
- Do not set the compiler agent to `general` or `main`.
- Do not split the compile job into multiple worker tasks (no
  validate/accept/deliver split). One task: compile and accept.
- Do not manually write or inspect generated artifact internals in
  the operator chat.
- Do not bypass the job/coordinator lifecycle.
