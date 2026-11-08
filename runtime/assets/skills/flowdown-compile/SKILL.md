---
name: flowdown-compile
description: Start Flowdown compile or recompile work from the operator chat. Resolves the Project workspace, source, dependencies and typed ingress readiness, records operator decisions, starts one managed compile job, and reports the practical result. The coordinator chooses a one-worker simple path or a planner-plus-compiler complex path.
color: indigo
emoji: "🏗️"
vibe: Resolve real gaps with the operator, then let the managed compiler do the technical work.
metadata:
  player-one:
    emoji: "🏗️"
    summary: "Building, compiling or recompiling an existing Flowdown FLOW.md so it can run, from the operator's chat: close gaps with the operator (accounts, contacts, delivery routes, whether a channel flow answers or owns those messages), lint, readiness and capability checks, a test message per delivery route, then one managed compile job, its input requests and the result. Also picks the smallest update for a change to a built flow (flow_patch, a revision, or a recompile). Authoring is flowdown."
tier: core
tags: [flowdown, compile, jobs, builds]
disable-model-invocation: true
---

# Flowdown compile entry

Use when the operator wants an existing `FLOW.md` made runnable. Source authoring belongs to `flowdown`; corrections to an accepted flow normally use `flow_patch` or `flowdown-revise`.

Load `flow-build-chat` first. It owns the operator-facing setup and beta notice. This skill adds the state-machine compile hand-off.

## 1. Resolve the correct workspace and source

Use `project_current` and `workspace_list` to select the current Project's default non-agent workspace. Retain both its real UUID and the `localPath` returned by `workspace_list`; every absolute `flowPath` passed to a job tool is that `localPath` joined with the workspace-relative `FLOW.md` path. Workspace and Project UUIDs identify registry records and do not encode directory names.

Read `FLOW.md` and sibling `REVIEW.md`. `REVIEW.md` is authoritative where it clarifies or overrides the source. If the source is missing or needs structural authoring, stop and route to `flowdown`.

Do not lint yet. Complete the operator-facing inventory and gap-closing first, then lint the final source once as required by `flow-build-chat`.

## 2. Resolve operator-facing dependencies

Read `## Description`, `## What This Process Needs`, `## Setup`, `## Requires`, `## Trigger` and `## Entry Point`. Enumerate:

- accounts and external services;
- connections or direct broker bindings;
- contacts, recipients and rosters;
- exact outbound channel and account routes for every external recipient;
- skills and data sources;
- schedules and operator-tunable choices;
- every expected external sender or webhook source.

Call `flowdown_check_capabilities` once for declared tools and skills. Its result also supplies the runtime catalogue, exact recommended reference path and current operator-preflight state used by the compiler.

Call `flowdown_check_readiness({phase:"prebuild", path, ingress:[...], delivery:[...]})` for each channel or webhook input and every external output. Pass exact human and automated senders, conversations, event types and source scopes for ingress. For delivery, resolve the contact directory first and pass one entry per distinct channel/account route. A blank contact account means `accountId:"default"`; account IDs are channel-specific, so never copy one from another channel.

After static readiness passes, ask the operator for permission to send one short test message per distinct delivery route. Use `oc_message` with the contact row's exact channel, address and `accountId`; do not omit or change a named account for the test. Send it once during this interactive pre-flight and record the successful route in `REVIEW.md`. Activation only reruns read-only readiness with the same `delivery` entries. If the operator declines the message, record delivery as unproven and do not describe the flow as end-to-end verified.

Run this admission inventory before asking the operator to choose ingress scope. For a newly authored flow, write the provisional source implied by the operator's requested outcome, then check it before presenting sender or webhook options. When the requested sender scope is broad or undecided, use `senderIds:["*"]` to inspect the existing adapter policy; this means every sender that policy admits, not unrestricted inbound access. Present true account-level widening as a separate operator action. Re-run readiness against the final scope after the operator decides.

Ownership of the inbound is part of that scope question and belongs to the operator, not the compiler. A channel-message flow runs alongside the agent by default, so both reply; a flow can instead own the messages its filter matches, and then the agent never sees them and no per-sender chat is created. Ask plainly which they want, record the answer in `REVIEW.md`, and read back the exact scope it applies to, because an ownership decision on too broad a filter silences the agent on messages the operator still expects answered.

Ask one more question of the same messages: does the flow answer the person who sent them, or does it record, forward, file or filter them? An answering flow reads what a person wrote, so it routes on a model and the build requires one. A flow that only files or forwards decides on the message's own fields, and the trigger row says so with `"inbound": { "routing": "deterministic" }`. Record which it is in `REVIEW.md` alongside the ownership answer, in the operator's words rather than the field's: the two are asked together because a flow that owns an address and answers nobody is the case where getting either wrong is silent. If the answer is "it depends on what the message says", it answers the person, and the default stands.

Resolve safe lookups with existing tools. Missing recipients, rosters, accounts, permissions and business choices require the operator. Execute the source's `## Setup` steps with them interactively and record every answer or completed action in `REVIEW.md` before dispatch. Use the operator-present chat for these questions; do not defer a known question to the job system.

The readiness tool is read-only. With operator approval, use the owning setup surface to correct a denied sender, disconnected account or webhook registration, then re-run readiness. Never widen access silently.

A `block` result stops the compile. A result that is ready for build but still needs real activation proof may proceed; tell the coordinator to build with triggers disabled.

## 3. Complete the operator pre-flight

Before creating a job, finish the full `flow-build-chat` arc:

1. every declared dependency, setup action and business choice is resolved;
2. the final `FLOW.md` and `REVIEW.md` have a completed source-bound semantic `PASS` from `flowdown_lint`; if the first response is `PENDING`, wait for its automatic chat callback without polling or scheduling a timer; if a gateway-restart system message arrives first, resume by calling `flowdown_lint` again for the same path and start the lint again from scratch;
3. readiness has no build blocker;
4. the operator has seen the plain-language summary and confirmed the flow in the UI;
5. `REVIEW.md` ends with the exact `## Operator pre-flight` block from `flow-build-chat`, bound to both this source hash and the preceding review content with no unresolved operator inputs.
6. Call `flowdown_check_capabilities` once more with the exact `readiness` record and `ingress` contract used above, plus a `credentials` entry for every credential the flow uses: a catalogue connection needs `connectionRef` (source, provider, adapter, id) and capability, a vault binding needs `bindingId`, `consumer` and `purpose`. Require `semanticLintForJobDispatch.ready: true` and `readyForJobDispatch: true`, then retain its complete `operatorPreflight`, `dispatchPermit` and `references` objects plus the readiness record and the same `credentials` list for `job_create`. The compiler reads that list from the seal; it cannot reach the connections catalogue, so an identity you resolve here and do not pass is a build refused after the artifact is written.

This is a hard dispatch gate. Do not create a compile job while a foreseeable operator question remains. The job system's `job_request_input` is a last resort for a genuinely new decision discovered during implementation, not a substitute for build-chat pre-flight.

Finish all ordinary `REVIEW.md` prose before semantic lint, then write only the excluded `## Operator pre-flight` seal block after the lint passes. Do not add findings, explanations or corrections elsewhere in `REVIEW.md` after linting. Any such change creates a new review hash: re-lint that final content, then write the seal.

The normal path uses one inventory call and one final permit call. If operator answers changed `REVIEW.md` after the inventory call, one intermediate capability call is required to obtain the new exact `sourceHash` and `reviewHash` before writing the seal; this is not a repeated confidence check. Do not call again when the files and ingress inputs are unchanged. Run readiness again only after an account, admission rule, registration or ingress contract changes.

## 4. Choose the smallest update path

| Change | Path |
|---|---|
| A value already in `bindings.json` | `flow_patch` |
| A local correction after the first build was rejected and no build was accepted | Resume the original job/run with a fresh `operation:"compile"` workflow and no `baseBuildId` |
| A local code or wording correction to an accepted artifact | Resume the original job/run; one `flowdown-compiler` worker using `flowdown-revise` |
| New or reordered steps, trigger kind, first skill/flow call, ask schema or reference shape | Managed compile job |

For either local correction, record the amendment in `REVIEW.md` and `FLOW.md` where appropriate, repeat the affected pre-flight and final capability check, then resume the original job and run with the fresh typed workflow. Use `operation:"compile"` without `baseBuildId` when no build has yet been accepted; use `operation:"revise"` with the latest accepted `baseBuildId` after acceptance. The server rejects the wrong mode and replaces that job's verified source snapshot before resuming its original coordinator. Do not create a second job merely because the first run completed.

When the active compile itself used `job_request_input`, and the operator answer changes `FLOW.md` or `REVIEW.md`, pass the fresh `operation:"compile"` workflow in `job_provide_input` with the answer. This atomically refreshes the same job's seal and unlocks its plan binding so the coordinator can update the plan and resume the existing compiler task. Passing the new hashes only in answer prose leaves the old seal intact and is insufficient. Section 6 has the full sequence and the recovery if that window has already closed.

The coordinator adds one correction task and dispatches one coding worker. It does not add a planner, rewrite `plan.md` or repeat the structural compile, even when the source was originally classified as complex. `task_spawn_worker` enforces this revision shape.

A structural change or stale compile attempt gets a fresh flow-specific compile job. Never reuse another flow's job.

## 5. Start one managed compile job for a structural build

Create a unique job named for the flow and attempt, using the `flowdown-compiler` member and captain strategy. The job starts its coordinator automatically.

Pass the sealed records as typed job metadata, not only as prose. For an external-ingress flow the shape is:

```json
{
  "workflow": {
    "kind": "flowdown-compile",
    "flowPath": "<absolute FLOW.md path>",
    "workspaceId": "<workspace UUID>",
    "operatorPreflight": {
      "version": 1,
      "sourceHash": "<operatorPreflight.sourceHash>",
      "reviewHash": "<operatorPreflight.reviewHash>",
      "token": "<operatorPreflight.token>"
    },
    "readiness": {
      "version": 1,
      "reportId": "<readiness.reportId>",
      "sourceHash": "<readiness.source.sourceHash>",
      "ingressContractDigest": "<readiness.ingressContractDigest>",
      "readyForBuild": true,
      "generatedAt": "<readiness.generatedAt>"
    },
    "dispatchPermit": {
      "version": 1,
      "sourceHash": "<dispatchPermit.sourceHash>",
      "reviewHash": "<dispatchPermit.reviewHash>",
      "capabilityReportDigest": "<dispatchPermit.capabilityReportDigest>",
      "capabilitiesReady": true,
      "externalIngress": true,
      "readinessReportId": "<dispatchPermit.readinessReportId>",
      "token": "<dispatchPermit.token>"
    }
  }
}
```

For a manual or schedule-only flow, omit `readiness`; its issued `dispatchPermit` has `externalIngress:false` and `readinessReportId:null`.

`job_create` accepts only a genuinely new compile. It verifies these records against the current files, exact ingress contract and server-issued records before writing the job, then consumes the dispatch permit once. `job_run` resumes the existing job for either a corrected, not-yet-accepted compile (`operation:"compile"`, no `baseBuildId`) or an accepted-build revision (`operation:"revise"`, latest `baseBuildId`). `task_spawn_worker` verifies the durable job snapshot before every planner or compiler claim. A missing, reused or stale permit returns to this build chat without opening a job callback.

Keep the brief compact and factual. It carries source facts, operator decisions and acceptance criteria, not a task plan; the specialist coordinator owns the execution shape.

```text
Compile the Flowdown source at <absolute FLOW.md path>.

Workspace id: <workspace UUID>
Flow name: <flow name>
Flow path: <absolute path>

Resolved inputs:
- FLOW.md lint: passed
- REVIEW.md amendments: <short list or none>
- connections/bindings: <stable names or none>
- contacts/lists: <stable ids or none>
- delivery routes: <channel/account pairs or none; pre-flight message pass | unproven>
- skills/data sources: <names or none>
- operator decisions: <short list or none>
- operator pre-flight: complete for source hash <sha256>
- operator pre-flight permit: attached as typed job workflow metadata
- unresolved operator inputs: none
- capability report: <runtime root, catalogue path and recommended example path, verbatim from flowdown_check_capabilities.references>
- readiness report: <report id, readyForBuild, readyForActivation, readyForLive, non-pass check codes>
- recorded execution-process error: <stable code or none>; runtime diagnostics: pass | block | unknown
- trigger state required at build: active | disabled

Return typed build plus readiness evidence. This is a managed Flowdown compile; use flowdown-compile-coordinator.
```

Do not paste skill procedures, provider records, log tails, secrets or `FLOW.md` into the job brief. The line above is the only trigger-error diagnosis in the brief. Do not label ownership or add a free-form cause.

## 6. Wait for verified completion

Keep the coordinator's canonical session key. A run ending is not a reply. Before reacting, call `job_status` and `worker_list`; a claimed or active task is still running.

### Answering a `job_request_input` callback

If the answer changes `FLOW.md` or `REVIEW.md`, amend the files, re-lint, re-run `flowdown_check_capabilities`, and pass that fresh `operation:"compile"` workflow **in the same `job_provide_input` call** as the answer. That refreshes the seal, unlocks the plan binding, and keeps the compiler's task and session, so its finished manifest and passing tests still count.

Prose alone spends the job's one pending-input window and leaves the old seal standing: the compiler's next write returns `flowdown_compile_plan_locked`, and the re-seal then has no door, since the job is no longer pending. From there, re-seal and call `job_run({ resumeRunId, workflow, supersedeActiveStage: true })`, which rebinds the in-flight stage and keeps the worker.

Resume the existing coordinator when its job is healthy. Do not start a replacement because one turn stopped or because a compile takes several minutes.

## 7. Report the result

Translate the coordinator's typed result into what is true for the operator.

- Accepted and activation-ready: say what will now happen and through the operator's familiar service.
- Accepted but activation proof pending: say the implementation is ready but name the one real test or registration still needed; do not call it live.
- Blocked or rejected: state the practical gap and next choice, without dumping IDs or compiler terminology.

After activation, offer the operator testing phase. Run real cases, verify decisions and side effects, record corrections in `REVIEW.md`, and use the smallest revision path.

## Diagnostic language

Never use “platform issue” as a confident category or heading. For an unexplained failure, check the relevant bounded runtime evidence first and say it *might* be a platform issue only while the mechanism remains unknown. Once evidence identifies the mechanism, name it directly and omit the generic label. Report build observations under a neutral heading such as “Findings from this build”.

## Constraints

- Do not author generated artifact code from the operator chat.
- Do not call `flow_build` here.
- Do not create separate validate, accept or delivery jobs.
- Do not expose secrets, raw provider metadata or internal IDs in operator-facing text.
- Do not select a model in this skill. Accurate reasoning/coding task types let the routing table select it.
