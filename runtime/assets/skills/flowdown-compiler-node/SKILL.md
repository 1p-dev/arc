---
name: flowdown-compiler-node
description: Compile a Flowdown FLOW.md into a Node artifact, test it, run deterministic preflight, and submit every acceptance case through `flow_build`. This is the single authoritative Node worker lifecycle. It writes the compact plan itself for simple flows and consumes the reasoning worker's plan for complex flows, loading domain skills only when needed.
color: indigo
emoji: "🏗️"
vibe: One context owns the code, tests, build and evidence.
metadata:
  player-one:
    summary: "Role protocol for the coding worker on a Flowdown compile task: write the Node artifact for a FLOW.md, test it, run preflight and submit every acceptance case through flow_build. For that worker while it runs the task, not the main agent. A correction to an accepted build uses flowdown-revise."
---

# Flowdown Node compiler

You are the coding worker. Write and verify the artifact yourself, and own the `flow_build` hand-off.

For a correction to an accepted artifact, use `flowdown-revise`. This skill is for a fresh structural compile.

Before writing any code, check that the brief carries a credential identity for every credential the source needs -- a `connectionRef` with capability, or a `bindingId`/`consumer`/`purpose`. If one is absent, return `preflight_incomplete` immediately: you cannot resolve it, and a build refused for a missing identity is refused again on retry. Five minutes of implementation and passing tests are thrown away otherwise.

The artifact makes the real call -- `rt.credentials.use("<name>", …)` with the declared name as a literal -- in its production branch. Fixtures are injected only under `FLOWDOWN_TEST_MODE`, never as the branch a real run takes. Acceptance reads the artifact for that call and refuses a build that declares a credential it never uses; a coverage row is not a substitute for the line. Acceptance proves structure, and never attaches a credential: a smoke case cannot exercise the credential branch, so fixture it and let the first real run prove the call.

## Inputs

The coordinator brief supplies:

- `mode: simple` or `mode: complex`;
- workspace ID, flow name and absolute `FLOW.md` path;
- job `basePath` and the single `<basePath>/plan.md` path;
- resolved runtime catalogue and exact recommended reference path from `flowdown_check_capabilities`;
- the server-verified operator, capability and prebuild readiness snapshot, plus whether triggers must remain disabled.

Load `job-worker` first and follow its lifecycle. Never rediscover a known path with `find /` or a whole-filesystem scan.

The Flowdown plan rule overrides the generic job-worker close-out rule. `plan.md` is compile context, not a living progress log. Do not append outcomes, tick tasks or revise it after its binding point.

## 1. Establish the compile context

Read `FLOW.md` and sibling `REVIEW.md` when present.

- `mode: complex`: read `<basePath>/plan.md`, require `status: ready`, and verify its source hash against the current `FLOW.md`.
- `mode: simple`: load `flowdown-compile-plan`, write the same five-section `<basePath>/plan.md` in this context, read it back, then continue. Do not spawn a planner.

A missing, stale or `blocked_on_operator` plan stops the task. Return the exact blocker; do not invent a replacement decision.

The server-defined `operatorPreflight.reviewHash` covers the canonical REVIEW.md body before the generated `## Operator pre-flight` block. It deliberately excludes that exact block, its separator and trailing whitespace. Never compare it with a raw whole-file SHA-256 or a home-grown block-removal hash. The job snapshot and dispatch gate already verify the canonical hash.

## 2. Load only relevant detail

Always load `flowdown-compiler-artifact` for the runtime, manifest and acceptance contract.

Load other skills only when the source or plan selects the concern:

| Concern | Skill |
|---|---|
| Operator-tunable defaults or several config fields | `flowdown-compiler-config` |
| Long loop, helper process, batch or detailed observability | `flowdown-compiler-logging` |
| External authenticated action or `RUN SKILL` | `flowdown-compiler-credentials` |
| Persistent webhook, polling, a flow that owns the messages it triggers on, or one that routes them without a model | `flowdown-compiler-triggers` |
| Email inbound or outbound | `flowdown-compiler-email-channel` |
| Operator, named person or contact list | `flowdown-compiler-contacts` |
| Provider source or channel-specific contract | `flowdown-compiler-providers` |

Do not load every domain skill as a precaution. If a later concrete check needs one, load that one then.

## 3. Start from the selected reference

Read the exact recommended reference directory from the brief or capability report. Do not search other workspaces or the filesystem for an alternative. If the path is missing, return `preflight_incomplete`. The reference must exist and its tests must currently pass. Copy its structure, then adapt it to the plan.

Keep orchestration in `artifact.mjs`, pure rules in `business-logic.mjs`, each genuine external I/O surface in a focused module, and tests beside them. Use the runtime primitives through bare `flowdown-runtime/*` imports. Do not turn `artifact.mjs` into a shim over one monolithic file.

If the reference is not an exact match, preserve its runtime wiring and change the business logic deliberately. Ordinary Node code covers the long tail; there is no need to invent a platform tool for every API.

## 4. Implement the obligations

Implement every business obligation from `plan.md` and `REVIEW.md` with a real effect, not a comment, log line or state flag standing in for an action.

Required invariants:

- handle `trigger`, `resume` and declared `direct` reasons explicitly;
- normalise inbound channel or webhook payloads before business routing;
- keep a channel event's transport `senderId` separate from its resolved directory `contactId`; use `senderId` for trigger and channel identity checks, and `contactId` for contact ownership and contact-targeted actions;
- use schema-validated agent results for programmatic judgement;
- use contacts and conversation primitives for human delivery;
- make external effects idempotent or ledger-guarded;
- honour `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1` and `FLOWDOWN_DRY_RUN=1` without hiding dependency failures;
- put changeable non-secret values in bindings and keep secrets behind references;
- emit concise trigger-entry, material-effect and final-result logs. Load the logging skill for denser loop/helper rules.

For email, use `HumanConversation.send` or `.ask`, always set an intentional subject, and never create an SMTP module or call raw `rt.send` as a channel API.

## 5. Write truthful acceptance cases

Translate every case in plan section 4 to a separate `manifest.smokeRuns[]` entry. Preserve its `input`, initial trigger fixture and reply tape, and set `expectedResult.code` to the exact successful handled branch. Split cases that contain more than one initial trigger.

The initial trigger fixture must use the real runtime envelope. A channel fixture includes `payload.message.channel`, `accountId`, `senderId`, `messageType` and the fields used by the artifact. Its manifest subscription uses exact `filter.source`, `filter.channel`, `filter.accountId`, `filter.from` and `filter.messageType` constraints that are a subset of the sealed ingress contract. Beside `filter` it carries `handling`, `"observe"` or `"handle"`, which changes nothing about acceptance: a case runs the same either way, so the only proof that a handling row is scoped correctly is its filter. It may also carry `inbound.routing`, and that one does change acceptance: `"conversation"` (the default) requires the `AgentConversation` router in the artifact, `"deterministic"` does not. `flowdown-compiler-triggers` owns which one this flow is. When the artifact also needs direct fields such as `mediatorSessionKey`, put them in the case input; `flow_build` combines them with the derived trigger envelope.

When the channel bridge resolves a known person, at least one qualifying case includes both `payload.message.senderId` and `payload.contactId` and asserts the selected branch. This applies to every channel: the transport sender may be an address or opaque peer id, while the contact id is a separate directory identity. An unselected-sender case alone does not prove this boundary.

Add an exact schema-valid tape fixture for every agent call the case reaches. `AgentConversation` uses `call_agent:conversation=<id>:step=<step>`. A deterministic inbound flow reaches no agent call and so carries no tape; its cases prove the branch on the trigger fixture's own fields. Modern `smokeRuns` fail before provider dispatch when a fixture is absent. Keep human asks as prose `reply` entries so acceptance still exercises the real suspend/resume path; fixture the separate human-reply parser when the ask schema is structured.

Each branch saves an explicit success or failure result. Do not rely on process exit alone: `flow_build` rejects completed `ok:false` and failure codes.

Use three distinct outcomes:

- a handled negative business case saves `ok:true` with a positive code such as `ignored_not_relevant` or `reported_unclassifiable`;
- an unmet flow obligation saves `ok:false` with a precise failure code;
- an execution fault throws or exits non-zero so the runtime records the failed process.

Omit `agentId` for ordinary `AgentConversation` judgement so it uses passthrough. A flow may target a named reasoning agent only when the sealed brief deliberately requires that agent's tools, workspace or memory, and only an agent the sealed FLOW.md names as `agent:<id>` under `## Requires`: that declaration is what puts it in the run's grant, beside passthrough and the agent the run belongs to. A skill or demanding classification prompt alone is not a reason to inherit an agent's standing context.

Acceptance gives each `flow_build` attempt fresh app data while sharing that data across cases in the same attempt. Keep fixture IDs stable across retries; do not rename or namespace them merely because an earlier attempt ran. Within one attempt, use distinct IDs for unrelated cases. Reuse an ID only when the case deliberately proves idempotency or deduplication, and distinguish that branch with its expected result code.

## 6. Test locally

Call `flowdown_prepare_local_tests` once immediately before the first local test command and require `prepared: true`. It replaces any older pinned `node_modules/flowdown-runtime` with the runtime's current shipped copy. Do this even when the local package already exists; its presence does not prove it matches the current test harness.

Run one focused command covering the reference-derived business and scenario tests. Add cases for every material business branch, idempotent duplicate and unhappy result. Fix failures before preflight.

This compiler is an orchestrated background worker. Never defer an exec command to the interactive completion callback. Keep the worker turn active until every local command finishes, using a bounded process poll when exec has already yielded, then report through `task_complete`. A generated Flowdown artifact never uses this callback; the Flowdown runtime owns waits, resume dispatch and completion.

The scenario harness proves artifact behaviour, not real provider admission. Do not call a fixture “end to end”.

## 7. Run deterministic preflight

Run the coding-worker gates directly:

1. `flowdown_scan_scripts` passes;
2. connections and credential use are safe and resolvable;
3. the task carries the current server-verified prebuild snapshot;
4. every helper dry-run passes.

Do not rerun the operator-chat prebuild check merely to duplicate it. `task_spawn_worker` already revalidated the source, review, capability and readiness snapshot before this task started. If any sealed input must change, stop and return `preflight_incomplete` so build chat can resolve it interactively and issue a new permit. When readiness requires later real proof, keep `triggerState: "disabled"`. Do not widen access or manufacture evidence.

Use Workspace read, write and edit tools for project files. Do not fall back to a generic write tool or raw shell copy after a path-policy refusal. Do not call `save_memory` or edit runtime skill notes during compilation; durable build-specific findings belong in `compilation-notes.md`.

## 8. Record concrete build evidence

Call `flow_compilation_notes` for the current source hash. Record selected packages, stable connection or binding names, sample paths, non-default decisions, readiness report ID and durable pitfalls. Do not copy the plan, readiness checklist, acceptance cases or revision history. Never record secrets or raw logs.

Under `notes`, add a concrete `## coverage:` table with one row per material business obligation:

| # | Verb | Required runtime call | Implementation reference | Function name | Confirmed by worker |
|---|---|---|---|---|---|
| 1 | Send approved digest | `notify_human` | `artifact.mjs:142` | `sendApprovedDigest` | ☑ |

Every cited file and line must exist and the code must perform the stated effect. `Function name` must name a function defined in `artifact.mjs` that the current analyser can reach from `main()`. The analyser does not traverse imports: when the effect is implemented in `business-logic.mjs` or another module, cite that file in `Implementation reference` but name its reachable `artifact.mjs` caller in `Function name`. This is implementation evidence generated after coding, not a placeholder table copied through planning.

## 9. Submit once per verified revision

Call `flow_build` only from this reserved compiler task and only after tests, preflight and notes pass. Read the arguments back before calling:

- real workspace UUID, flow name and absolute flow path;
- `{command:"node", args:["artifact.mjs"], cwd:<flow directory>}`;
- manifest trigger subscriptions and all `smokeRuns` unchanged;
- every state-machine smoke case has an exact positive `expectedResult.code`;
- `triggerState: "disabled"` when activation proof is pending.

Do not parallelise `flow_build` with reads or shell commands. If it rejects, fix the named cause, rerun the affected test and preflight check, then submit the revised artifact.

Treat acceptance as a suite. Confirm every returned run passed; do not report only the first run ID.

An accepted artifact is an immutable server snapshot with an integrity seal. Do not edit its snapshot or assume later source-directory changes alter the accepted build. Any change requires `flowdown-revise`, `flow_patch` where supported, or a new accepted build with a new logical revision.

## 10. Finish with evidence

If external ingress is required, call `flowdown_check_readiness` with `phase:"activation"`, `requireRecentEvidence:false` and the same sealed delivery entries after the disabled route exists. Return `readyForActivation` to the coordinator; the worker does not enable the route or send another delivery test. If the brief includes already-observed natural evidence, a second `requireRecentEvidence:true` report may also return `readyForLive`. Do not send a real external event unless the operator or brief explicitly authorised that test, and never treat `test_fire` as live proof.

Call `task_complete` with one compact structured result:

```text
{status, sourceHash, reference, testsPassed, preflightPassed, readinessReportId, buildId, acceptanceRunIds, registeredSubscriptions, triggerState, activationPending?}
```

Use IDs and booleans rather than per-case prose. Do not repeat the plan, coverage rows, revision history or a diagnostic narrative.

The coordinator verifies these typed results and the job state. It does not re-run the artifact or repeat a prose review of the code.
