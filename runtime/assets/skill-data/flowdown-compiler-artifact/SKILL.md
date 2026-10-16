---
name: flowdown-compiler-artifact
description: Write a Node Flowdown artifact and manifest from the compact compile plan. Covers the invocation state machine, runtime primitives, manifest and independent acceptance-case contract, structured results, smoke safety, and the final `flow_build` hand-off without repeating provider-specific guidance.
color: indigo
emoji: "🏗️"
disable-model-invocation: true
metadata:
  player-one:
    emoji: "🏗️"
---

# Flowdown Node artifact contract

Use this with `flowdown-compiler-node`. The Node compiler owns the workflow; this skill defines the code and manifest contract. The compact `plan.md` owns business obligations and non-default decisions. Provider, contact, credential, webhook and email details stay in their focused skills.

## Sources of truth

Read these in order:

1. the exact `FLOW.md` and sibling `REVIEW.md`;
2. the current-source-hash `plan.md`;
3. the capability report's runtime catalogue and closest tested reference;
4. live tool schemas for `flow_build` and readiness calls.

Do not recover a known path with a filesystem-wide search. Do not copy old artifacts before comparing their source hash and runtime version.

## Files and imports

Keep the smallest useful structure:

- `artifact.mjs` for orchestration and runtime entry;
- `business-logic.mjs` for pure decisions;
- `business-logic.test.mjs` and `scenarios.test.mjs` for focused behaviour;
- `manifest.json` for artifact, trigger, binding and acceptance definitions;
- focused modules only for genuine external I/O boundaries.

Import the vendored runtime through bare package specifiers:

```js
import { FlowdownRuntime } from "flowdown-runtime";
import { runArtifact } from "flowdown-runtime/helpers";
import { AgentConversation, HumanConversation } from "flowdown-runtime/conversation";
import { normaliseInbound } from "flowdown-runtime/inbound";
```

Import only the subpaths listed in the runtime's `package.json` `exports`, such as `flowdown-runtime/state` or `flowdown-runtime/scenario-runner`. A file path inside the package, such as `flowdown-runtime/lib/conversation.mjs`, fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`.

Never embed an absolute runtime path or create a symlink. `flow_build` vendors the package into the accepted flow. For local tests, copy the capability report's runtime package root into `node_modules/flowdown-runtime`.

## Invocation state machine

Every invocation is a fresh process. Durable per-run state belongs in `rt.state`; cross-run state belongs under `FLOWDOWN_APP_DATA_DIR`.

Handle each declared entry explicitly:

- `trigger`: validate the runtime envelope, normalise inbound content, then route the business event;
- `resume`: read the saved state-machine step and handle `ask.completed`, `ask.timeout` and `ask.failed`;
- `direct`: validate the declared entry-point schema before running business logic.

The canonical trigger envelope is:

```json
{
  "trigger": {
    "id": "flow_trigger_<hash>",
    "type": "event",
    "reason": "natural",
    "declaration": { "eventType": "channel.message", "filter": {} }
  },
  "payload": {}
}
```

Read `rt.input.trigger.declaration.eventType`, `rt.input.trigger.reason` and `rt.input.payload`. Do not guess alternate paths.

For `channel.message`, validate only adapter-guaranteed envelope fields at entry: `channel`, `accountId`, `senderId`, `messageType`, and the content fields the artifact uses. A campaign ID, ticket reference or other business state is resolved after admission, not required from the adapter.

Checkpoint the private `__rt.step` before each wait. After `rt.await`, return and let the process exit normally. Resume events may be delivered more than once, so every material external effect needs a state or external idempotency guard.

## Interpretation and conversations

Human-written text is data, not a routing API. Use `normaliseInbound` for address fields, then a schema-constrained `AgentConversation` for classification, extraction or routing. Dispatch on the structured result.

`normaliseInbound` is unconditional: acceptance refuses an inbound flow that walks the raw payload, because envelope shapes differ per channel and move under a flow that parses them itself. The router is required when the trigger row routes as `"conversation"`, which is the default and covers every flow that answers a person. A flow that records, forwards, files, filters on normalised fields or claims a message for a machine declares `"inbound": { "routing": "deterministic" }` on the trigger row and dispatches on the normalised fields instead; `flowdown-compiler-triggers` owns the declaration. Only a person's words are off limits to `if` and regex.

Omit `agentId` for ordinary judgement so the runtime uses passthrough. A flow may target a named reasoning agent only when the source deliberately requires that agent's tools, workspace or memory. Every run's grant, acceptance included, admits passthrough, the agent the run belongs to, and each agent the sealed FLOW.md names as `agent:<id>` under `## Requires`; any other `agentId` is answered 403, and a declared agent that does not exist refuses the build before acceptance. Acceptance runs as passthrough, so `main` is callable there only when FLOW.md declares `agent:main`: never default a configurable agent to `main`. When the source needs a named agent its `## Requires` does not declare, report that gap instead of substituting passthrough or another agent. Prompt guidance and response schemas belong in the flow and do not by themselves justify a named agent.

Use `HumanConversation` for human delivery and replies. For email, set an intentional subject. Do not implement SMTP or use raw send calls as a replacement channel API. **To reply to the chat that triggered the flow, target the session**: `new HumanConversation(rt, { target: { kind: "session", sessionKey } })`, or call `rt.injectIntoSession({ sessionKey, message })` directly. A session target carries no subject and no urgency — those belong to a concrete `(channel, address)` destination. **A runtime call can be refused for something the caller got wrong** — the target chat has been deleted, for instance. That arrives as a thrown error whose `name` is `FlowRuntimeCallerError`, carrying `error` (a machine code such as `session_target_not_found`) and `status`; everything else still throws as before. Handle it in the step's `ON ERROR` if the flow has something sensible to do — say so and finish — rather than letting it crash: a refusal is the flow being told no, not the artifact being broken, and no healing pass will make the chat come back. **The refusal's `error` and `message` are for the `ON ERROR` branch and the flow's own result, never for a person**: raw runtime errors are not put in front of a human, so say what happened in the flow's own words and keep the code for the trail. **And the build now checks that every `HumanConversation` target is one the runtime could deliver to** — a session needs a `sessionKey`, a channel needs both a `channel` and an `address` — so acceptance fails, naming the target, rather than the flow being accepted and failing on its first real run.

For every ask:

- supply a schema and stable smoke key;
- persist the current step before waiting;
- handle completed, timed-out and failed outcomes;
- persist the interpreted reply before the next runtime call;
- use the contacts directory for operator or named-contact targets.

Validate every ID before passing it to a runtime call. Log raw technical errors for diagnostics, but never send raw error messages or stack text to a person.

## Structured results

Keep execution health and business outcome separate. The runtime status describes whether the process ran. The saved result describes whether the flow fulfilled its obligation.

- handled success, including an expected negative decision: `{ok:true, code:"<positive handled outcome>", ...}`;
- missing input: `{ok:false, code:"missing_input", missing:[...]}`;
- blocked dependency or rule: `{ok:false, code:"blocked", reason:"..."}`;
- unhandled exception: let the runtime record `artifact_failed`.

For example, a non-matching message handled according to policy may return `{ok:true, code:"ignored_not_relevant"}`. Failure to perform a required classification returns `ok:false`; successfully sending the required fallback report returns `{ok:true, code:"reported_unclassifiable"}`. Do not swallow an exception and claim success. Acceptance rejects a saved business failure even when the process exits cleanly.

Prefer safety by construction. Keep restricted data out of downstream composers and effects instead of adding a token-overlap or substring scanner over their finished output. Any additional rejection guard must be required by the source or `REVIEW.md` and precise enough to preserve nearby valid cases.

## Manifest contract

Required fields for a managed compile are `flowName`, `flowPath`, `sourceHash`, `artifact`, and a non-empty modern `smokeRuns` suite. Include `triggerSubscriptions`, `bindings` and `entryPoint` when declared. The single-case `smokeInput` and `smokeTape` forms are compatibility inputs for trusted legacy re-acceptance only; a managed compiler job cannot downgrade to them.

Prefer `smokeRuns` for every new compile:

```json
{
  "flowName": "support-triage",
  "flowPath": "/absolute/workspace/flows/support-triage/FLOW.md",
  "sourceHash": "<sha256>",
  "artifact": { "command": "node", "args": ["artifact.mjs"], "cwd": "/absolute/workspace/flows/support-triage" },
  "triggerSubscriptions": [
    {
      "type": "event",
      "eventType": "channel.message",
      "channel": "email",
      "filter": {
        "source": "channel",
        "channel": "email",
        "accountId": "support",
        "from": ["sender@example.com"],
        "messageType": "text"
      },
      "handling": "observe"
    }
  ],
  "smokeRuns": [
    {
      "name": "urgent message is escalated",
      "expectedResult": { "code": "escalated" },
      "trigger": {
        "payload": {
          "message": {
            "channel": "email",
            "accountId": "support",
            "senderId": "sender@example.com",
            "chatId": "sender@example.com",
            "messageType": "text",
            "text": "The service is unavailable"
          }
        }
      },
      "tape": [
        {
          "for": "call_agent:conversation=router:step=classify",
          "payload": { "kind": "urgent", "summary": "Service unavailable" }
        }
      ]
    }
  ],
  "bindings": { "credentials": [] }
}
```

Use the real workspace UUID and an absolute `flowPath`. A source with both a trigger and an entry point includes both manifest sections.

A channel row's `handling` sits beside `filter` and says what the match does with the message: `"observe"`, the default, leaves the agent its ordinary turn, and `"handle"` claims the message so no agent turn is made and no per-sender chat is created. Emit `"handle"` only where the source says the flow owns those messages, because a handling row silences the agent for everything its filter matches. Any other value is refused when the build is accepted. `flowdown-compiler-triggers` owns the contract.

A clock-driven flow declares one schedule row instead of a channel row: `{ "kind": "cron", "schedule": "0 10 * * 1,3,5", "timezone": "UTC" }` (five-field cron, IANA timezone). The scheduler reads `schedule`. It registers active on acceptance and needs no readiness report; only channel and webhook rows register disabled until activation readiness passes.

## Independent acceptance cases

Translate every plan acceptance case to one `smokeRuns[]` entry. `flow_build` executes cases independently and in order. Never flatten branches into one tape.

Each case contains:

- a stable, descriptive name;
- optional direct `input`;
- at most one initial `trigger` fixture, or one legacy trigger tape entry;
- one scripted tape sequence for the asks and waits in that branch;
- `expectedResult.code` naming the exact successful handled branch;
- an artifact result whose success or failure matches the case expectation.

For every rejection or safety guard, include a close pair: one case where the guard must fire and one nearby valid case that must return its full successful result and material effect. Hold unrelated inputs steady where practical. A negative-only case proves that a guard fires, not that it is precise.

Use `x.result` for custom `ScenarioRunner` assertions. It throws when the artifact saved no result, so a missing output cannot make an assertion pass accidentally. Use `x.resultContains(...)` for subset checks; do not read the mock runtime's private result field.

The trigger fixture supplies the actual start input. For a channel trigger, include the real `payload.message` fields used by the artifact and match the subscription's channel, account, sender, conversation and message type. The subscription filter must use exact `source`, `channel` and `accountId`, a non-wildcard `from` subset, and matching optional conversation/message-type constraints from the sealed readiness contract. Put direct-only fields such as `mediatorSessionKey` in the case `input`; the build boundary merges them with the trigger envelope.

Use one tape entry per ask or wait. `AgentConversation` assigns `call_agent:conversation=<id>:step=<step>` automatically; add that exact marker and a schema-valid `payload` for every agent call reached by the case. Add `ask_flow:flowName=<name>` (or `:step=<step>` when the case calls the same child more than once) with a schema-valid result for every child-flow call. Modern `smokeRuns` dispatch neither a real model nor a child artifact when an exact fixture is required, and fail on a missing or invalid fixture. The real fallback exists only for legacy top-level `smokeInput` or `smokeTape` re-acceptance.

Include a human-style `reply` entry for each real human reply path so the actual suspend/resume path runs. For a structured human decision, also fixture its schema parser as `call_agent:conversation=human-reply:step=<human-step>`; this keeps the parser deterministic without bypassing ask registration, completion or resume.

An empty tape is valid for a branch that makes no asks. A case with two initial trigger entries, an invalid input object, mismatched channel/account, a completed `{ok:false}` result or a different successful result code must fail acceptance.

The runtime gives each build attempt a fresh `FLOWDOWN_APP_DATA_DIR`. Cases within that attempt share it so deliberate duplicate and idempotency cases still work; later build attempts cannot inherit an earlier attempt's ledger. Use unique event IDs for unrelated cases and reuse one only when the expected branch is explicitly the duplicate path.

Acceptance proves artifact behaviour under controlled input. It does not prove provider admission, an allowlist, public webhook reachability or real external delivery. Those remain readiness evidence.

## Smoke safety

The acceptance environment sets:

- `FLOWDOWN_TEST_MODE=1`;
- `FLOWDOWN_ACCEPTANCE_SMOKE=1`;
- `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`.

Runtime conversation, notification and wait primitives honour smoke mode. Direct SDKs, raw `fetch`, external file writes and other custom effects do not. Guard each such effect with `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS` while still validating that its dependency and input are present.

Keep fixture IDs and sample data inside the smoke path. Never let a smoke constant reach production state or an external call.

## Focused verification

Before `flow_build`:

1. run the pure business tests;
2. run every scenario test and confirm it reaches the intended business function and material effect;
3. run script scanning, credential checks, typed readiness and helper dry-runs through `flowdown-compiler-preflight`;
4. write concrete implementation references to `compilation-notes.md` through `flow_compilation_notes`.

Scenarios prove routing and effects. Logs or static reachability alone do not prove that a real trigger reaches the correct branch.

## Build hand-off

Call `flow_build` once per verified revision with:

- the real workspace UUID;
- absolute `flowPath` and artifact `cwd`;
- exact source text and current source hash;
- unchanged trigger subscriptions, bindings and all acceptance cases;
- `triggerState:"disabled"` whenever activation proof is pending.

Read the typed result. Require every `acceptance.runs[]` item to save an explicit successful terminal result and pass, and require the registered subscription count to match the manifest. A rejected build names the deterministic condition to fix; rerun only the affected test and preflight check before resubmitting.

Treat `triggers.subscriptions[].declaration` in the result as the canonical runtime form. The runtime may add documented defaults such as `messageType: "text"` for `channel.message`; do not reinterpret a synthetic fixture as transport evidence.

The accepted artifact is an immutable integrity-sealed snapshot of the exact staged bytes that passed this gate. Do not edit the snapshot or rely on later source-directory changes. Patch, instantiate, backup, start and resume paths verify the seal before reuse, and a new accepted revision is required for changed executable bytes.

Do not open a hand-written runtime client, write build rows directly, start a synthetic flow as ingress proof, or register triggers through a second path.

## Frequent defects

- Returning success without calling the business function for that route.
- Requiring business state in the channel envelope.
- Forgetting timeout and failed resume outcomes.
- Passing an empty ID into contacts or another runtime call.
- Calling an LLM skill with `passthrough` and assuming the skill grants tools.
- Calling a named agent, `main` included, that FLOW.md does not declare as `agent:<id>` under `## Requires`.
- Polling instead of registering a timer wait.
- Passing `undefined` to `rt.state.set`; omit the call or use `null` deliberately.
- Sending unsanitised agent text to a human surface.
- Inlining skill bodies or asking an artifact agent to load skills itself. Pass named skills through the runtime agent-call option.
