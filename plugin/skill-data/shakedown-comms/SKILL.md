---
name: shakedown-comms
parent: shakedown
description: Deep-dive shakedown probes for channels, webhooks, cron schedules, flows and the operator surfaces. Load when the shakedown's Channels or Automation lane came back red or unclear, or when recent change landed in messaging, triggers or scheduling.
metadata:
  openclaw:
    emoji: "📡"
    always: false
disable-model-invocation: true
---

# Shakedown: channels, automation and operator surfaces

Everything here delivers to somebody, which makes the blast radius the first consideration rather than an afterthought.

**Send only to the operator's own handle**, or to a test destination they name in that same message. Never a contact list, never a group, never an outbound email to a real correspondent, never a broadcast. A channel probe proves the send path resolves and delivers; it does not need a stranger to receive anything.

Use the probe brief and verdict contract from `shakedown`. Each channel is its own eligibility test: not configured means `skip`, with the reason.

## Channels

| # | Probe | Observe |
|---|---|---|
| C.1 | Webchat: a turn through the web session | delivered and rendered |
| C.2 | Telegram: send to the operator's own chat, then reply from it | both directions land |
| C.3 | Telegram: disable the account, re-enable it, send again | the update offset is kept, so no backlog is replayed or lost |
| C.4 | WhatsApp: send to the operator's own number | delivered; group policy is not silently dropping it |
| C.5 | Email: send to the operator's own address, then reply to that mail | the **correspondent** is reported as the trigger conversation, not our own mailbox |
| C.6 | Matrix, Discord or Slack where configured | delivered; auth resolves without racing the token |
| C.7 | A configured-but-disabled channel | reported as unavailable to the agent, with the reason, rather than failing silently |
| C.8 | `channel_pairing` state for every configured channel | accurate, and matching what `connections` says |

C.5 is the one that has actually broken: an inbound reply attributed to our own mailbox routes the conversation to the wrong place, so the operator sees a thread talking to itself.

## Webhooks

| # | Probe | Observe |
|---|---|---|
| W.1 | `oc_webhook` register a hook with the run tag | returns a public URL on the `/webhooks` prefix that tenant ingress actually routes |
| W.2 | Call that URL from outside | the hook fires and the agent receives the payload |
| W.3 | Wrong secret, then wrong method | each rejected with a clear status |
| W.4 | Inbound hooks switched off in config | the tool reports **unavailable to the agent**, not only in the UI |
| W.5 | Delete at cleanup | the URL stops resolving |

W.1 is a prefix question, not a routing-code question. A hook that works on the gateway directly and 404s publicly means the prefix and the ingress disagree.

## Cron

| # | Probe | Observe |
|---|---|---|
| S.1 | `oc_cron` add a job with the run tag, a minute out | listed with its next fire time |
| S.2 | Let it fire, then read its runs | a run recorded with its outcome |
| S.3 | A **quiet** run (nothing to report) that the operator asked to be reported | the report is still delivered, and the notice **names the schedule** |
| S.4 | A quiet run whose delivery is suppressed | recorded as a miss, rather than as a success |
| S.5 | Run-now | executes immediately, separately from the schedule |
| S.6 | Edit the cadence, re-list | the new cadence returned |
| S.7 | Delete at cleanup | gone from the list and from the scheduler |

S.3 and S.4 are the same invariant from both sides: silence is a result, and an operator who asked for a report gets one either way.

## Flows

| # | Probe | Observe |
|---|---|---|
| F.1 | `list_flows`, then `flow_describe` one | shapes and steps returned |
| F.2 | `flowdown_lint` a deliberately broken flow | the specific error at the right line |
| F.3 | `flowdown_check_capabilities` / `_check_readiness` | missing prerequisites named individually |
| F.4 | Compile a small two-step flow with the run tag | compiles, with the right shape |
| F.5 | `flow_runs_start`, then `flow_runs_get` / `_events` / `_tree` | the run reaches the end and the tree shows both steps |
| F.6 | `flow_triggers_set_state`, then `flow_triggers_fire` | the run starts from the trigger |
| F.7 | A step gated on operator approval | it holds until the operator answers, and then proceeds |
| F.8 | `flow_triggers_unregister_flow` at cleanup | the trigger is gone |

A compile that accepts a broken flow and a compile that rejects a good one are both real, and they look the same from the outside. F.2 and F.4 together are what separate them.

### The end-to-end flow (started in Step 0, read last)

One flow that goes the whole way: compiled the way an operator's flow is compiled, run with a value the driver made up, reaching a channel, using the broker, and finishing with that value in its result. It exists so the run has a single line that says the flow pipeline works on **this** instance, read mechanically rather than judged.

**Start it before any lane** (shakedown Step 0, point 5). The compile is a managed job on the model route and takes ten to fifteen minutes when other work shares that route -- measured 11 min 17 s on a dev instance with three other lanes running. Started at lane 9 it would stall the run for that long; started first, it is ready by the time lane 9 comes round.

**Authoring.** Write the fixture below, verbatim, to `flows/shakedown-e2e/FLOW.md` in a workspace of the testing project with `workspace_write_file`. Do not let a compile turn rewrite it into something the linter likes better: the fixture already carries the tagline, the typed Entry Point arguments and the required Healing sections, and a compile that still edits the source has found a linter change worth reporting.

**Compiling.** In a chat in the testing project: *"Compile the existing Flowdown source 'flows/shakedown-e2e/FLOW.md' in workspace '<id>' through the normal managed Flowdown compile job. All operator choices are resolved; do not ask another question. The flow has an Entry Point with two arguments, nonce and sessionKey, and uses no credential and no connection. Follow flowdown-compile: dispatch the coordinator and compiler workers through job_create and report the accepted result back here."* Note the job id. You are done with it until lane 9.

**Reading it (lane 9).** `flow_runs_get`/`flow_describe` until a build for `shakedown-e2e` is `built` **and accepted** -- an unaccepted build is not ready. Then, with a nonce you make up now (`sd-` plus eight random characters) and the session key of the chat you are watching:

| # | Probe | Observe |
|---|---|---|
| F.9 | `flow_runs_start({ workspaceId, flowName: "shakedown-e2e", input: { nonce, sessionKey } })` -- the **tool**, which passes the Entry Point reason; a raw `flow.runs.start` RPC without a reason was #582 | the run reaches `completed` within a minute |
| F.10 | `flow_runs_events` on that run | `session_inject` into the watching chat; `result_saved` with `output.output.nonce` equal to your nonce and `pong: true` |
| F.11 | the watching chat's history | a message reading `shakedown-pong <your nonce>` |
| F.12 | the broker, against the real run: `flow.runtime.credentials.request` with a binding name the run was never granted | refused with *"credential binding is missing, expired, or released"* -- never granted |

**PASS** is all four on one run with one nonce. Write the verdict line with the arm named: `arm=entrypoint+webchat secret=refusal`. The nonce is what makes a stale run, or another instance's run, unable to pass as this one.

**The secret arm, honestly.** Generated flow code may not touch the vault at all -- `vault_resolve`, secret environment variables and credential headers are all rejected by the artifact security lint -- so a flow only ever uses a secret through the broker, bound through a **connection**. On a plain instance there is no test connection to bind, so what this flow proves is the negative half: the broker refuses a binding the run does not hold (F.12), and the compile passed the lint. Say `secret=refusal` and nothing more. The positive half -- a lease granted and a broker-applied authenticated call -- needs the instance booted with a test connection receiver (`EASY_TEST_CONNECTION_RECEIVER_URL`), registers the `easy-test-service` adapter, and is `secret=granted`; on an instance without it, do not claim it.

**A side effect to know about.** The pong is injected into the watching chat as a *user* message, so the agent in that chat wakes, answers it, and may run a search -- one model turn per run. That is why the watching chat is one in the testing project, never a person's.

**Cleanup.** `flow_runs_clear` **scoped to the flow name** (never an unscoped clear -- #548 was a whole instance's run history), delete the compile job, remove `flows/shakedown-e2e/` from the workspace.

**What it does not prove.** The compile ran on this instance's model route and this build's lint; it says nothing about another instance's runtime image, broker configuration or channel plugins. It does not exercise healing: the flow is meant to succeed.

#### The fixture: `flows/shakedown-e2e/FLOW.md`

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
This process is run by a script that reads its result mechanically. The
result must be an object with a `nonce` field holding the nonce as received
and a `pong` field set to true. A healed artifact that changes either field
name has not been healed.

## Steps

### Acknowledge the ping in the watching chat
Post the message `shakedown-pong <nonce>` into the watching chat identified
by the provided argument, where `<nonce>` is the nonce exactly as received.

> **ON ERROR:** stop and report the failure; do not retry into a different chat.

### Report the nonce back
Finish with a result of `{ nonce: <the nonce as received>, pong: true }`.

## On Flow Error
**STOP**
```

## Operator surfaces

| # | Probe | Observe |
|---|---|---|
| O.1 | `operator_notify` | lands in the operator's inbox |
| O.2 | `operator_ask` | blocks until answered, then returns the answer |
| O.3 | `operator_open_chat` | the one-click nudge opens the right chat, in the right project |
| O.4 | `user_prompt` | reaches the operator and the answer returns |
| O.5 | `bug-report` composed from text the operator wrote | filed **verbatim**, not rewritten into the template |
| O.6 | `whoami` and `chat_info` | identity, role, project and session key all correct |

## Reading a red result

- **Delivered but never received** is nearly always the destination, not the channel. Confirm the handle resolves before calling the channel broken.
- **A hook that works locally and 404s publicly** is W.1: the prefix, not the handler.
- **A cron job that fires but says nothing** is S.3 or S.4, and the two are distinguished only by the run record. Read it before deciding.
- For a live fault rather than a test finding, `flow-router` owns trigger and provider diagnosis, and `trigger-debugging` owns a trigger that will not fire.
