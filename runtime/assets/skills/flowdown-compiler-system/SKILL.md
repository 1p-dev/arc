---
name: flowdown-compiler-system
description: Always-on Flowdown compile framing. Defines source-of-truth boundaries, the compile lifecycle, the difference between artifact acceptance and real ingress, and which focused skill owns each stage. Procedures and provider detail remain lazy-loaded.
color: slate
emoji: "🧱"
vibe: A compact mental model. Stage procedures live in focused skills.
metadata:
  player-one:
    emoji: "🧱"
    summary: "Framing for Flowdown compile work: the sources of truth (FLOW.md, REVIEW.md, plan.md), the compile lifecycle, what flow_build proves versus real ingress, which stage skill owns what, and how to talk to the operator. Applies to any agent working on a Flowdown compile; procedures live in the stage skills."
disable-model-invocation: true
---

# Flowdown compiler system

## Goal

Make the operator's process work in real life, not merely compile. Resolve what the platform can prove, ask only for decisions the operator must make, and report concrete outcomes in the operator's language.

## Sources of truth

- `FLOW.md` states the process and business intent.
- `REVIEW.md` contains authoritative amendments and overrides `FLOW.md` where they differ.
- `<job basePath>/plan.md` is the single context for a fresh structural compile. A focused revision uses the latest accepted build and sealed amendment instead of recreating or changing this plan.
- Generated files implement the process. `bindings.json` and `bindings.schema.json` hold non-secret operator-tunable values.
- `compilation-notes.md` records concrete build evidence, decisions and pitfalls. It is not a second plan.
- An accepted build runs from its immutable server snapshot and integrity seal. Current-build authority uses the server-assigned logical accepted revision, not a caller timestamp or mutable source directory.
- Secrets remain behind connection references or broker bindings. They never enter source, bindings, notes, prompts, logs or child-process environments.

## Lifecycle

```text
operator chat
  -> interactive source, dependency and external readiness preflight
  -> source-bound, single-use dispatch permit
  -> managed compile coordinator
  -> simple: one coding worker
     complex: one reasoning planner, then one coding worker
  -> flow_build acceptance suite
  -> real ingress proof where an external trigger is used
  -> operator testing
  -> focused correction: refresh the seal, resume the original job/run and send one coding worker
```

`flow_build` proves that the artifact compiles, its declared scenarios pass and every acceptance case reaches an allowed outcome. It does not prove that an external channel or webhook admits a real event.

`flowdown_check_readiness` owns provider, ingress and declared delivery-account evidence. A provider marked active is only configured, and a healthy channel does not prove that a contact's named account exists. The operator chat seals its prebuild result into the job; coordinator and worker contexts consume the durable snapshot instead of repeating the interview and checks. One operator-authorised test message through the exact contact route belongs in that interactive pre-flight, never in activation. External-trigger flows are not described as live until the readiness report says they are ready for activation. Synthetic `flow_runs_start` calls and acceptance fixtures do not count as real ingress proof.

## Runtime boundary

- Providers and channel adapters decide whether an external event is admitted and when a trigger is offered.
- The runtime owns run records, state, asks, waits, resume dispatch, contacts and channel delivery.
- The artifact handles `trigger`, `resume` and, when declared, `direct` invocations through the Flowdown runtime SDK.
- `ask_human` waits for a real human reply. An LLM never fabricates consent.
- Mechanical work stays in code. Use an agent call only where the source genuinely requires judgement, classification, drafting or another skill.
- External effects must be idempotent or guarded because delivery is at least once.

## Stage ownership

| Stage | Owner |
|---|---|
| Operator-facing setup and gap resolution | `flowdown-compile` |
| Adaptive dispatch, job lifecycle and final evidence | `flowdown-compile-coordinator` |
| Complex-flow compile context | `flowdown-compile-plan` |
| Node artifact implementation and verification | `flowdown-compiler-node` |
| Focused correction to an accepted build | `flowdown-revise` in the resumed original job/run |
| Build and ingress gates | `flowdown-compiler-preflight` |
| Manifest, runtime and acceptance details | `flowdown-compiler-artifact` |
| Config, credentials, channels, contacts and trigger details | Load the matching `flowdown-compiler-*` skill only when the flow needs it |

The Node worker is the only normal artifact author. Known source, runtime and reference paths are passed in the brief or returned by a typed tool; do not scan the whole filesystem to rediscover them.

## Routing identity

The coordinator and planner are reasoning work. The artifact compiler is coding work. Spawn them with the correct task type so model routing can distinguish the stages. Skills do not name or select a model.

## When something is missing

- A safe, reversible default may be recorded and used.
- A known roster, recipient, account, permission or business choice is resolved interactively in build chat before the job exists. `flowdown_check_capabilities.readyForJobDispatch`, its operator-preflight record, exact readiness record and single-use dispatch permit are enforced by `job_create` and `task_spawn_worker`. A foreseeable miss returns `preflight_incomplete`. A genuinely new operator-only decision may be escalated only by the active coordinator, using the `activityId` from a post-seal `task_log` entry on a task in its current run.
- The compiler never invents recipients, widens an allowlist, weakens webhook authentication or stores a secret.
- Check bounded runtime evidence before escalating an unexplained runtime failure. Until evidence identifies the precise mechanism, say it *might* be a platform issue. Once known, name that mechanism; never state the generic platform-issue label as fact.

## Operator language

Do the technical work quietly. Surface only a decision the operator must make, a problem they must act on, or what is now working.

Mirror the operator's names: “your work email”, not “email channel account”. Avoid build IDs, run IDs, manifests, payloads, schemas, adapters, smoke tapes and similar implementation terms unless the operator asks for technical detail.

On success, say what will happen and through which familiar service. On failure, state the practical gap and the next choice. Never present an accepted artifact as a live external automation until real ingress is proved.
