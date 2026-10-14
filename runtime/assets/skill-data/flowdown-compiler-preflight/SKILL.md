---
name: flowdown-compiler-preflight
description: Run the deterministic gates required before a Flowdown compile job is dispatched, an artifact is accepted, or an external trigger is activated. Owns the operator-chat readiness seal, job snapshot boundary, script, credential and helper checks, and post-build ingress proof.
color: indigo
emoji: "✅"
disable-model-invocation: true
metadata:
  player-one:
    emoji: "✅"
---

# Flowdown compiler preflight

Synthetic acceptance starts after the external admission boundary. It can prove artifact behaviour, but it cannot prove that an account is connected, a sender is admitted, a webhook route is authentic, or a real event can reach the trigger.

## 1. Seal external readiness with the operator

The operator-present build chat owns prebuild readiness. Before `job_create`, call `flowdown_check_readiness` with `phase:"prebuild"`, the exact source path, every intended external ingress and every distinct outbound channel/account route.

```jsonc
{
  "path": "<absolute FLOW.md path>",
  "workspaceId": "<workspace UUID>",
  "phase": "prebuild",
  "ingress": [
    {
      "id": "primary-email",
      "kind": "channel",
      "channel": "email",
      "accountId": "<configured account id>",
      "senderIds": ["<expected human or automated sender>"],
      "messageType": "text"
    }
  ],
  "delivery": [
    {
      "id": "primary-output",
      "channel": "<delivery channel>",
      "accountId": "<exact channel account or default>"
    }
  ]
}
```

Derive expected senders, conversations, provider identities, event types and delivery routes from `FLOW.md`, `REVIEW.md`, the contacts directory, real samples and the operator's decisions. A blank contact account is the channel's `default` account; never reuse an account ID from another channel. A channel trigger must narrow the same ingress contract in its manifest with exact `filter.source`, `filter.channel`, `filter.accountId`, non-wildcard `filter.from`, and `filter.messageType` where the readiness expectation declares one. The trigger may be narrower than the ingress contract, never broader. A row that owns the messages it matches narrows the same way, and it needs the operator's recorded decision as well as the sealed contract, because the scope that goes unanswered by the agent is exactly the scope the filter names.

Changing a trigger row's declaration mints a new subscription id in the staged `disabled` state, so an edit as small as adding message ownership to a live flow puts it back through activation readiness. Expect it and say so; a row whose declaration is untouched keeps its id and its state.

Interpret the typed result:

- `readyForBuild:false` or any required `block` check stops before job creation.
- `readyForBuild:true` permits an external-trigger build, but the build must register those triggers disabled.
- `unknown` admission, account health or external registration never becomes a guessed pass.

The readiness tool is read-only. Use the owning setup surface with the operator to correct an account, allowlist or registration, then rerun the check. Never widen access, weaken authentication or invent evidence.

After the final `REVIEW.md` operator marker exists, call `flowdown_check_capabilities` with this exact readiness record and ingress contract. Only `readyForJobDispatch:true` supplies the `operatorPreflight` and single-use `dispatchPermit` records accepted by `job_create`.

## 2. Consume the sealed snapshot once

`job_create` rechecks the current source, review, capabilities, ingress digest and issued readiness record before writing the job, then consumes the dispatch permit. `task_spawn_worker` revalidates the durable job snapshot before each permitted planner or compiler claim. The coordinator, planner and compiler do not repeat the interactive prebuild checks merely to rebuild confidence.

If `FLOW.md`, `REVIEW.md` or the ingress contract changes, stop and return to build chat for a fresh operator seal. Do not patch the source inside the job and do not turn a foreseeable setup gap into `job_request_input`.

`flow_build` is restricted to the reserved compiler task. It rechecks the source and review seal, and for complex flows re-hashes the canonical completed plan immediately before building.

## 3. Run artifact-local gates in the coding worker

Call `flowdown_scan_scripts({flowPath, extraScriptDirs?})`. Any error blocks the build. Report its file, line, stable finding code and suggested fix. The scanner owns hard-coded home paths, external-skill paths, unavailable binaries and suspicious absolute paths; add new mechanical patterns there rather than duplicating them in prose.

Each external integration uses one supported `manifest.bindings.credentials` form:

- Catalogue connection: `{name, connectionRef, capability, access}` with a durable assignment whose capability and access cover this flow.
- Long-tail direct binding: `{name, bindingId, consumer, purpose}` with an HTTP policy covering the exact host, methods and paths.

Prefer the catalogue form when it exists. Reject missing or stale bindings, credential-file reads, raw secret environment variables, authentication-header interpolation, direct vault resolution, or passing the process environment to a child. Artifact code uses `rt.credentials` only.

For every helper the artifact spawns, run it with `FLOWDOWN_DRY_RUN=1`. It must validate non-secret configuration and binding names, check binaries and paths, make no external request or write, return a structured result, and fail clearly when a required dependency is missing.

Keep the compile context compact: report IDs and digests, stable connection names, non-pass check codes, helper outcomes and required trigger state. Never paste secrets, raw provider records or log tails into `plan.md`.

When the sealed trigger record carries an earlier execution error, pass it internally only as `recorded execution-process error: <stable code>; gateway diagnostics: pass | block | unknown`. Do not label ownership or add a free-form cause to a compiler brief.

## 4. Prove activation and live ingress separately

After `flow_build` accepts the immutable artifact and registers external triggers disabled, call `flowdown_check_readiness` with `phase:"activation"`, `requireRecentEvidence:false` and the same `delivery` entries. This report must bind the exact current build, source, path, workspace and ingress digest. It rechecks delivery status without sending another message.

- `readyForActivation:false`: leave the route disabled and return the stable blocking check.
- `readyForActivation:true`: the coordinator may enable the exact route.
- If natural proof is required, call again after an attributable real event with `requireRecentEvidence:true`; only `readyForLive:true` permits a live claim.

`flow_runs_start`, acceptance fixtures, trigger counters and `test_fire` never count as natural ingress proof. Do not send a real external event unless the operator authorised the probe.

## Diagnostic language

When an event is missing, inspect the readiness report's bounded runtime evidence first. It distinguishes connection errors, adapter rejection, trigger near-misses and attributable fires without an unbounded log search.

Until evidence identifies the precise mechanism, say the problem *might* be a platform issue. Once known, name that mechanism. Never state the generic platform-issue label as fact.
