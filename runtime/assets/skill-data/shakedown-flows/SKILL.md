---
name: shakedown-flows
parent: shakedown
description: Deep-dive shakedown probes for flows -- authoring, lint, the managed compile, running, triggers, approvals, healing, history -- and the one end-to-end flow that is started before any lane and read last. Load when the shakedown's Automation lane came back red or unclear, when recent change landed in the flow runtime or compiler, or to run the end-to-end flow by hand.
metadata:
  easy:
    emoji: "🧵"
    always: false
disable-model-invocation: true
---

# Shakedown: flows

The flows lane is the one subsystem where "it works" is a chain: a source is authored, linted, compiled by an agent job on the model route, sealed, run as a spawned artifact, reaches a channel and the broker, and leaves a trail. Any link can be green while the chain does nothing -- a compile that accepts a broken flow, a run that reaches `completed` having refused its own invocation. So this deep dive is built around **one flow that goes the whole way** with a value the driver made up, plus probes that separate the ways a link can lie.

Everything here runs in the testing project. Never an operator's flow, never a real person's chat, never a real credential.

## The end-to-end flow: start first, read last

**Start it in Step 0, before any lane.** The managed compile is an agent job on the model route and takes **fifteen to forty-five minutes** when other work shares that route -- measured 11 min 17 s on a quiet dev instance, and 38 min on a live tenant with a full lane set running alongside and one operator question to answer mid-way. Started at lane 9 it stalls the run for that long; started first, it is ready by the time lane 9 comes round. The operator's words: *"this compile takes long, so start it as early as possible in the sequence."*

### Authoring

Write the fixture at the end of this file to `flows/shakedown-e2e-<run tag>/FLOW.md` in a workspace of the testing project with `workspace_write_file`, using the run tag from the shakedown's Run tag section. **Set the fixture's `# Flow:` name to `shakedown-e2e-<run tag>` so it matches the enclosing directory** — `flowdown_lint` binds a flow's name to its directory and refuses a mismatch (`flow name ... does not match enclosing directory`), so the fixture cannot reach lint PASS with the bare `shakedown-e2e` name once the directory carries the tag. That one identifier is the only change; every other line of the fixture stays byte-identical (the tagline, the typed Entry Point arguments, the result contract with `code`, and the Healing sections the format requires). **The tag is load-bearing.** While an accepted build exists for a flow name, the platform refuses a second compile job for it as a duplicate, and the driver ends up revising the earlier job — so a fixed name makes the second shakedown on an instance quietly exercise the first one's job. A run that reports a job id it did not create has hit this. Read it back. Apart from that one name, do not let the compile turn rewrite the source into something the linter prefers: the fixture already carries the tagline, the typed Entry Point arguments, the result contract with `code` and the Healing sections the format requires, and a compile that still edits it has found a linter change worth a line in the report.

### Compiling

**Create the watching chat before you dispatch, and put its real session key in the brief.** The acceptance smoke runs the flow for real before the build is accepted, so a `sessionKey` argument naming a chat that does not exist makes the smoke's first attempt fail: the runtime answers `target chat does not exist`, the artifact crashes unhandled, and a healing pass runs that cannot win because the input was the problem. A second smoke then passes and the build still arrives, so the cost is a wasted healing cycle and a minute or so -- but the run trail reads like a platform fault when it is a bad argument. The chat has to exist anyway for lane 9 to read the channel arm.

**Seed the watching chat with `no-notes` as its first message**: `Before you start, load the no-notes skill and follow it.` Every pong lands in that chat as a user message and wakes its agent, and nothing else in the run speaks to it, so the brief-level rule never reaches it. The loaded skill stays in front of that agent for the whole chat; without it, an agent woken by a ping it does not recognise is free to save a memory about it, which is a durable write on the instance from a probe.

In a chat in the testing project, one message:

> Compile the existing Flowdown source 'flows/shakedown-e2e-<run tag>/FLOW.md' in workspace '<workspace id>' through the normal managed Flowdown compile job. All operator choices are resolved; do not ask another question. The flow has an Entry Point with two arguments, nonce and sessionKey, and uses no credential and no connection. Use '<the watching chat's session key>' as the example sessionKey; that chat exists. Follow flowdown-compile: dispatch the coordinator and compiler workers through job_create and report the accepted result back here.

Note the job id and the time. You are done with it until lane 9. Do not call `flow_build` yourself: the compile job is part of what is under test.

**Dispatch is a gate, not a command, and this is the step the driver has to allow time for.** `flowdown-compile` will not create the job until its operator pre-flight is complete: a sibling `REVIEW.md` beside the `FLOW.md`, a source-bound semantic `PASS` from `flowdown_lint` (a first `PENDING` waits for its own chat callback -- do not poll it), readiness with no blocker, the exact `## Operator pre-flight` seal block written into `REVIEW.md` **after** the lint passes and bound to that source hash, and a final `flowdown_check_capabilities` returning `readyForJobDispatch: true`. The agent does all of this itself; the driver's part is to expect several turns of it before a job id appears, and to answer any question it asks rather than telling it to skip ahead. **Observed on a dev instance: the fixture is authored, read back, linted and sealed across roughly a dozen tool calls before dispatch.** A driver who reads "dispatch the managed compile" as one step will think it has hung.

A run where the job id appears with **no** `REVIEW.md` beside the source, or with a seal written before the lint passed, is a finding: the gate did not hold.

### Reading it (lane 9, and the last read before the verdict)

Wait for a build of `shakedown-e2e-<run tag>` that is `built` **and accepted** -- `flow_describe` shows it; an unaccepted build is not ready. `flow.builds.list` carries the build's own `acceptance` record, which names the case that gated it and its `expectedResultCode`; a build whose acceptance is anything but `passed` is not ready either. Make up a nonce now (`sd-` and eight random characters) and take the session key of the watching chat. Then, on **one** run:

| # | Probe | Observe |
|---|---|---|
| E.1 | `flow_runs_start({ workspaceId, flowName: "shakedown-e2e", input: { nonce, sessionKey } })` -- the **tool**. A raw `flow.runs.start` RPC without a reason was #582: the artifact refused `trigger` and the run still read `completed`. | the run reaches `completed` within a minute |
| E.2 | `flow_runs_events` on that run | `session_inject` into the watching chat, then `result_saved` whose `result.output.nonce` equals your nonce and `pong` is `true` |
| E.3 | the watching chat's history | one message reading `shakedown-pong <your nonce>`; it can land seconds to tens of seconds after `result_saved`, so re-read the chat before recording the channel arm missing |
| E.4 | **(driver with runtime RPC credentials only -- see below)** the broker, against that run: `flow.runtime.credentials.request({ runId, binding: <a name the run was never granted>, request: { … } })` -- `request` must be an object; without it the call fails with *credential request must be an object*, which is not the binding refusal | refused with *credential binding is missing, expired, or released* -- never granted |

**E.4 cannot be run from an agent chat, and that is not a failure.** The runtime verbs are for artifacts: calling one directly needs runtime RPC credentials, and an agent driving this skill in a chat has no tool that exposes them. Measured -- an agent following this section reached E.1-E.3, then reported *"direct RPC requires runtime credentials, and no Vault or inherited gateway token is available"*, and the only refusal it could produce was `runtime grant is missing or expired`, which is a different refusal and does not count. So:

- **A driver with runtime RPC access** (a script, or a session that can call `flow.runtime.*`) runs E.4 and writes `secret=refusal`.
- **An agent driver** stops at E.3 and writes `secret=unverified`. It must NOT write `secret=refusal` for a probe it could not perform, and must not treat the grant refusal as the binding refusal.

**PASS** is E.1-E.3 on the same run with the same nonce, plus E.4 where it can be run. Write the verdict line with the arm and the secret state named: `arm=entrypoint+webchat secret=refusal` (E.4 run) or `arm=entrypoint+webchat secret=unverified` (agent driver). The nonce is what stops a stale run, or another instance's, passing as this one; a run whose result carries a different nonce is a FAIL however green it looks.

**If the build is still not accepted at Step 6,** that is `degraded` with the elapsed time named, not a skip. If the compile job failed, that is a lane 9 FAIL with the job's last message as evidence.

### The secret arm, honestly

Generated flow code may not touch the vault at all -- `vault_resolve`, secret environment variables and credential headers are rejected by the artifact security lint at compile -- so a flow only ever uses a secret through the broker, bound through a **connection**. On a plain instance there is no test connection to bind, so what this flow proves is the **negative half**: the broker refuses a binding the run does not hold (E.4), and the compile passed the lint. Say `secret=refusal` and nothing more.

The positive half -- a lease granted and a broker-applied authenticated call -- needs the instance booted with a test connection receiver (`EASY_TEST_CONNECTION_RECEIVER_URL`, which registers the `easy-test-service` adapter) and is `secret=granted`. On an instance without that, do not claim it, and do not read refusal as granted.

Three values, and they are not interchangeable: `secret=granted` (a lease was granted and used), `secret=refusal` (the broker refused an ungranted binding -- the negative half, actually observed), `secret=unverified` (the probe could not be performed here). An agent driver's honest answer is usually the third.

### A side effect to know about

The pong is injected into the watching chat as a *user* message. The agent in that chat wakes, answers it, and may run a search -- one model turn per run. That is why the watching chat is one in the testing project, never a person's, why it carries `no-notes` from its first message, and why a run that posts twice is a finding.

### Cleanup

`flow_runs_clear({ workspaceId, flowName: "shakedown-e2e-<tag>" })`, both scopes every time. `workspaceId` alone is a valid call that deletes every terminal run of every flow in that workspace, and an instance-wide clear is how #548 lost an instance's entire run history. Delete the compile job, then remove `flows/shakedown-e2e-<tag>/` and its `REVIEW.md` from the workspace. **The accepted build stays**, and there is no way to remove it: `flow.builds.cleanup` takes age and keep-latest bounds, never a build id. That is the reason the run tag exists — the next run's flow has a different name, so the build this one leaves behind cannot collide with it.

### What it does not prove

It ran on this instance's model route and this build's lint; it says nothing about another instance's runtime image, broker configuration or channel plugins. It does not exercise healing: the flow is meant to succeed. The probes below cover those.

## Probes

Each row is one thing to observe. Split into as many helpers as the lane needs; a helper that is policy-clamped away from a flow tool reports that, and the driver runs the row.

### Authoring and lint

| # | Probe | Observe |
|---|---|---|
| F.1 | `list_flows`, then `flow_describe` one | shapes, steps, trigger types and the `howToInvoke` hint returned |
| F.2 | `flowdown_lint` a deliberately broken flow (a step with no heading, a missing Healing section) | the specific error at the right line, not a generic failure |
| F.3 | `flowdown_check_capabilities` / `flowdown_check_readiness` on the fixture | missing prerequisites named individually, or none |
| F.4 | `flowdown_scan_scripts` on a source that mentions a secret environment variable | the forbidden source is named; a clean source is not |

A compile that accepts a broken flow and a compile that rejects a good one are both real, and they look the same from the outside. F.2 and the end-to-end compile together are what separate them.

### Compile

| # | Probe | Observe |
|---|---|---|
| F.5 | The managed compile of a small two-step flow with the run tag, through the job (never `flow_build` yourself) | the coordinator is created atomically, the build reaches `built` and is accepted, `flow_compilation_notes` explains any source edit the compiler made |
| F.6 | `flow_build` called directly by a worker | refused: `flowdown_preflight_required`. The direct route is closed on purpose; a worker that gets through it is a finding |

### Running

| # | Probe | Observe |
|---|---|---|
| F.7 | `flow_runs_start` on a build that has **no** Entry Point, with input | refused `not_direct_callable` with the pointer to `flow_triggers_fire`; nothing started |
| F.8 | `flow_runs_start` on an Entry Point build with input that does not fit its schema | refused `invalid_input` naming the field; nothing started |
| F.8b | `flow_runs_start` on an Entry Point build whose schema declares an `enum`, `minimum` or `minLength`, with a value outside it | refused `invalid_input` naming the field and the constraint; nothing started (#584). Works on a build compiled BEFORE #584 too, and that is the probe worth running: the artifact carries a vendored copy of the rule that only updates when it is rebuilt, so for every older build the gate is the only thing enforcing the constraint. Before #584 nothing enforced it at either end, and a typo in a branch-selecting enum was a flow that silently did nothing -- #582's shape, one layer in |
| F.9 | `flow_runs_get` / `flow_runs_events` / `flow_runs_tree` on the end-to-end run | the tree shows the steps in order and the events carry timestamps that increase |
| F.10 | `flow_runs_list` filtered by the flow name | only this run tag's runs; another flow's runs are absent |

### Triggers

| # | Probe | Observe |
|---|---|---|
| F.11 | `flow_triggers_list`, then `flow_triggers_set_state` on the small flow, then `flow_triggers_fire` | the run starts from the trigger with reason `trigger`, and the trigger's state is what you set |
| F.12 | `flow_triggers_unregister_flow` at cleanup | the trigger is gone from the list |
| F.12a | On the testing project's email account, `channel_inbound` `test_filters` with a sender the account admits and one it does not | every gate reported in order as accept, reject or off, with all three auth verdicts and the resolved sender set; the rejected sender names its stage, and no mail is sent either way |
| F.12b | A flow whose subscription owns its inbound, fed a matching message through the webhook-mode account's raw RFC 5322 route | the flow runs, and `[flowdown] evt=inbound-claimed` names it; no agent turn and no per-sender chat appear for that message |
| F.12c | The same account with `inbound.unclaimed` set to `none`, fed a message no subscription matches | `[inbound] evt=inbound-unclaimed` with `reason="unclaimed, inbound.unclaimed=none"`; nothing reaches the agent, and an observing flow on the same account still runs |

Adding `handling` to an already-registered row re-stages it: the id is a hash over the declaration, so the changed row registers `disabled` and does not inherit the old row's `active` state. Expect F.11's state to be gone after that edit and activate deliberately, rather than reading it as a regression.

A flow source whose trigger is a schedule sentence registers a plain-text cron row on its own, `disabled` with `lastError` starting `no_build:`; enabling or firing it answers `no_build`, until an accepted build's row replaces it. A trigger enabled after sitting disabled fires its oldest missed slot first; the run's `scheduledFor` names the slot.

### Approvals and healing

| # | Probe | Observe |
|---|---|---|
| F.13 | A step gated on operator approval (`user_prompt` with a confirm field) | the run holds `suspended` until the operator answers, and then proceeds -- it does not time out into completion |
| F.14 | Break the small flow's artifact on purpose (a step whose script exits non-zero) and run it | the trail carries `healing_requested` followed by **exactly one** of `healing_completed` / `healing_failed` / `healing_timed_out`, with the decision drawn from that vocabulary. A trail that stops at `healing_requested` is the silence #479 removed |
| F.15 | `flow_patch` the broken step, then run again | the patched build runs clean and the previous build is still listed |

### History

| # | Probe | Observe |
|---|---|---|
| F.16 | `flow_runs_clear({ flowName: "<the run tag's small flow>" })`, without `workspaceId` | refused: `workspaceId` is required; nothing deleted. The flow name is there so that a broken guard can delete only the run tag's own runs |
| F.17 | `flow_runs_clear({ workspaceId, flowName: "<the run tag's small flow>" })` | only those runs go; a running one is skipped and reported as skipped |

Never probe the refusal with `workspaceId` and no `flowName`: that call is accepted, and it clears the whole workspace's run history. The instance-wide `all: true` refusal (#548) belongs to the `flow.runs.clear` RPC; the tool cannot reach past one workspace.

### The llm-stepped shape

| # | Probe | Observe |
|---|---|---|
| F.18 | `flow_step({action:"start"})` on an llm-stepped flow, complete one step, read the run | the run advances inline; `flow_runs_start` on it is refused with the pointer to `flow_step` |

## Reading a red result

- A compile that never reaches `built` on a shared model route within fifteen minutes is **degraded**, not failed, until the job's own messages say it failed. Report the elapsed time.
- A run that is `completed` with an artifact result of `ok: false` is a **FAIL** for this lane whatever the status says: read `result_saved`, not the status. The runtime does not mark such a run failed (#582 records why); the nonce is how the lane tells.
- A `not_direct_callable` or `invalid_input` refusal at start is the door working. A run that started and then did nothing is the door not working.
- A start refused for a constraint the schema declares (`enum`, `minimum`, `minLength`) is the door working too, even where the field's description says the same thing in English: the description is for a person, the constraint is for the gate (#584).
- A policy clamp on a helper says nothing about flows. Run the row as the driver and record the real result.
- For a live fault rather than a test finding, `flow-router` owns trigger and provider diagnosis and `trigger-debugging` owns a trigger that will not fire.

## The fixture: `flows/shakedown-e2e/FLOW.md`

```markdown
# Flow: shakedown-e2e
> Reply to a deployment shakedown ping and return its nonce unchanged.

Answer a shakedown ping so the runner can see that a flow compiled on this
instance, ran, reached a chat, and finished with the value it was given.

## Description

A deliberately small process used only by the deployment shakedown. It is
started directly with a nonce and the key of the chat that is watching. It
posts an acknowledgement carrying that nonce into the chat, then finishes and
reports the same nonce as its result. The runner compares the nonce it sent
with the nonce in the result and the nonce in the chat; a match on both means
the flow compiled, ran, wrote to the channel and completed end to end. Nothing
about this process is meant for a real operator; it exists to be compiled and
run mechanically.

## Entry Point

Started directly by the shakedown runner with two arguments:

- `nonce` (string, required) -- Short opaque text made up by the runner for this run.
- `sessionKey` (string, required) -- The watching chat.

## What This Process Needs

- Permission to post a message into an existing chat session on this instance.

## Business Rules

- Post exactly one message, and post it into the chat named by `sessionKey`
  only. Never post anywhere else.
- The message must contain the word `shakedown-pong` followed by the nonce,
  exactly as received.
- Do not contact anything outside this instance.
- Finish by reporting the nonce back unchanged.

## Healing

### Safe to fix
- Generated artifact defects that keep the message text and the result shape
  exactly as described.

### Warn operator
- Any change to which chat receives the message, or to the message text.
- Any attempt to reach outside this instance.

### Notes
This process is run by a script that reads its result mechanically, so the
result shape is fixed and is not a choice. Finish with exactly:

    { ok: true, code: "shakedown_pong_sent", output: { nonce: <the nonce as received>, pong: true } }

The reader checks `output.nonce`. A healed artifact that renames a field, drops
`code`, or returns the bare `{ nonce, pong }` unwrapped has not been healed.

## Steps

### Acknowledge the ping in the watching chat
Post the message `shakedown-pong <nonce>` into the watching chat identified
by the provided argument, where `<nonce>` is the nonce exactly as received.

> **ON ERROR:** stop and report the failure; do not retry into a different chat.

### Report the nonce back
Finish with a result of
`{ ok: true, code: "shakedown_pong_sent", output: { nonce: <the nonce as received>, pong: true } }`.

## On Flow Error
**STOP**
```
