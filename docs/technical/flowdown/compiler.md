# Linter and compiler

This page explains the compiler behind [Flows](https://docs.1p.dev/parts/flows/); the customer walkthrough is [Write your first flow](https://docs.1p.dev/guides/first-flow/).

The [Flowdown overview](README.md) gives the lifecycle in one list; this is the level below it. A `FLOW.md` is prose, and prose can be wrong in ways no compiler catches, so no stage trusts a claim it can check: each re-derives its inputs, and acceptance reads the artefact's own source, not the manifest describing it. The assistant drives it all through the same tools and runtime methods, and Settings > Activity > Flows (`/manage/flows`) is where the result is checked.

## The pipeline

1. **Lint pass 1, deterministic.** `runtime/src/flowdown/lib/pass1.ts` parses the file and runs every rule marked `pass: 1` in `runtime/src/flowdown/lib/rules.ts`: structure, error coverage, references, capabilities, style and healing. It needs no network and is instant. One pass-1 error stops the lint there: `flowdown_lint` returns `pass2: { skipped: true, status: "blocked" }` with reason `structural_errors`. `runtime/assets/flowdown/lint.ts` runs the same pass from the command line. The rules are on [Flowdown lint rules](../reference/flowdown-lint-rules.md).

2. **Lint pass 2, a prepared agent task.** The semantic rules need a reader, so the runtime starts two prepared passthrough tasks in hidden tool-less sessions: a primary evaluating the rules in order, and a challenge review evaluating them in reverse to falsify each proposed pass. Both receive `FLOW.md`, `REVIEW.md` and `PASS-1.json` as untrusted attachments, re-hashed as they are read, so an edit made after the lint started aborts the review. Findings merge and the stricter status wins. The system prompt is the body of the shipped `flowdown-lint` skill, read from disk at call time; if it is missing the linter answers `Z1`, a configuration failure, rather than inventing findings. Results are stored in `flow_semantic_lint_results` against both hashes, so a changed hash reports `stale`; `PENDING`, `INCOMPLETE` or a skipped rule authorises nothing. The command-line pass 2 posts to `/v1/chat/completions` and skips every rule when that endpoint is unreachable.

3. **The complexity gate.** `classifyFlowdownCompileComplexity` in `runtime/src/flowdown/builds/operator-preflight.ts` reads the parsed source for architectural signals: an entry-path count other than one, a durable `WAIT`, `ASK OPERATOR`, a `RUN FLOW` subflow, callback or correlation prose, fanout, join, race or quorum, independently failing branches, persistent webhook lifecycle, irreversible effects needing ordering or compensation, reference fusion, and any shape but `state-machine`. No signals means `simple`, one or more `complex`, and the first is recorded as the reason. Neither source length nor an unanswered operator question moves it.

4. **Plan or direct.** A simple flow gets one coding worker, which loads `flowdown-compile-plan`, writes the five-section `plan.md` and implements it in the same session. A complex flow gets a reasoning planner that writes the same file and stops; the coordinator gates it on the five sections, a matching source hash, `status: ready` and one acceptance case per material branch. `plan.md` is compile context, not a progress log, and is immutable from its binding point: compiler dispatch for a complex flow, first `flow_build` for a simple one.

5. **The compile job.** The build chat (`flowdown-compile`) settles accounts, connections, contacts and delivery routes with the operator, lints the source, and writes an `## Operator pre-flight` seal into `REVIEW.md` bound to both hashes. `flowdown_check_capabilities` then issues a single-use dispatch permit in `flow_dispatch_permits`, good for thirty minutes and one `job_create`. The coordinator (`flowdown-compile-coordinator`) never writes code or calls `flow_build`. The worker (`flowdown-compiler-node`) writes `artifact.mjs`, `business-logic.mjs`, a module per I/O boundary, its tests and `manifest.json`, then puts a coverage table in `compilation-notes.md` naming a reachable function per obligation.

6. **The permit at the build boundary.** `flow_build` verifies nine facts before writing anything (`runtime/src/gateway/player-one-registrations/runtime/flowBuildTool.ts`): the session belongs to a `flowdown-compile` job; the caller is the `flowdown-compiler` agent and that job's one reserved coding worker; path and workspace match the seal; the pre-flight permit and the server's own snapshot still verify against the files on disk; the stage reserved in `flow_compile_dispatches` belongs to this source revision; the plan hash matches; and job, run, task and worker are active. Each refusal names its condition and confirms nothing was written. Raw runtime RPC cannot reach this: `runFlowBuild` needs an in-process admission object only the verified path creates.

7. **Static gates before anything runs.** `runtime/src/flowdown/runtime/build-run.ts` stages the candidate privately, then checks the coverage contract and its reachability, entry invocation, primitive usage, recipient shapes and resolution, the entry-point schema, that every declared credential is called, and grounded acceptance: a flow that would contact nobody, or read an absent data file, fails here rather than on stubs. `runtime/src/flowdown/runtime/build-security.ts` scans artefact source for retired credential patterns: credential files, secret environment variables, credential headers, inherited environments. Declared vault bindings are opened once as the flow principal and released: a refusal fails the build, a missing grant leaves it accepted with triggers disabled. Build acceptance runs through the compiler worker rather than a separate human approval step, so a flow principal (`flow:<workspace>:<flow>`) receives no automatic connection grant (`unaskedGrantPrincipal` in `runtime/src/connections/service.ts` grants unasked only to the installation's owner agent). A flow cannot resolve or open a connected account during acceptance or a run until an operator grants that flow principal `discover` and `use` on the connection's Vault item; without that grant, `prepareUse` refuses with `VaultAccessDeniedError` and the build stays accepted with triggers disabled until the operator grants it. On upgrade, the one-time boot migration `2026-12-23-backfill-flow-connection-grants` writes explicit `discover` and `use` grants for existing accepted builds that already bind a connected account in their project. Recompiling or patching a flow in place keeps the same flow principal and grant; renaming or forking a flow creates a new principal that needs its own operator grant.

8. **The acceptance smoke run.** A fresh copy of the staged artefact is taken, and the manifest's `smokeRuns` cases run independently and in order, each with `FLOWDOWN_TEST_MODE=1`, `FLOWDOWN_ACCEPTANCE_SMOKE=1` and `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1` set. An agent call needs an exact tape fixture and fails before any model is dispatched. Human asks take the real reply path, so a broken suspend, resume or schema parse fails the build, not the first live run.

9. **Promotion.** The source hash is re-checked, the staged directory renamed into place, made read-only and sealed with a version 2 integrity hash over its content and executable intent; promotion refuses if the bytes moved since the acceptance snapshot. The build row goes to `flow_builds` with a server-allocated `acceptedRevision`, its triggers register in the same transaction, older accepted rows are marked superseded, and `build-info.json` lands beside `FLOW.md`.

10. **How a run picks a build.** `getLatestSuccessfulFlowBuild` selects on workspace and flow name where `status = 'built'`, ordered by `COALESCE(acceptedRevision, 0) DESC, createdAt DESC, id DESC`. Authority is that revision, never a caller timestamp or the source directory. Triggers, direct starts, `flow_patch`, backup and readiness all read through it.

## Where builds live

The build root is `flowdown-builds` under the state directory, resolved by `playerOneStatePath` in `runtime/src/canon/paths.ts`: on a fresh install, `~/.1p/flowdown-builds`. It holds `flow_compile_<uuid>` while a candidate is staged, `flow_acceptance_<uuid>` per attempt, and `flow_build_<uuid>` once promoted. Symbolic links are rejected at staging and at sealing. Cleanup sweeps expired failed builds, long-unreferenced ones and orphaned compile directories, keeping the latest per flow and anything a run uses.

## What fails a build

| Condition | Where it is caught |
|---|---|
| Any pass-1 lint error | `flowdown_lint`, before pass 2 |
| Semantic lint pending, incomplete or stale | build chat |
| A missing, expired or reused permit | `job_create`, then `flow_build` |
| A caller other than the reserved worker | `flow_build` |
| Source or review edited after the seal | `flow_build` |
| No `smokeRuns`, or a case with no `expectedResult.code` | acceptance assert |
| A placeholder coverage table | the coverage contract |
| A declared credential never called | the credential-use gate |
| A forbidden credential pattern | the agent-safe scan |
| A failing `scenarios.test.mjs` | the scenario gate |
| A credential the flow cannot open | the vault dry-open |
| A flow that would contact nobody | grounded acceptance |
| A case completing `ok: false` or missing its code | the smoke |
| Artefact bytes changed since acceptance | promotion |

A rejection names one condition, and the worker gets two revisions before escalation.

## Healing

Healing is a runtime pass, not part of the build. When a compiled run fails, `runtime/src/flowdown/runtime/healing.ts` hands the failure, the run, its build record and recent events to a subagent and asks for one decision: `no_change`, `fix_artifact`, `fix_flow_source`, `notify_operator` or `unsafe_to_fix`. It decides from the source's own `## Healing` section, which states what may be repaired automatically and what should warn a person.

It stops in several places. With no healing host registered the trail records `healing_unavailable` rather than staying silent. A caller-input refusal, where the flow asked for something that does not exist, records `runtime_refused`, tells the operator and runs no pass. Healing is requested once per run, and exactly one of `healing_completed`, `healing_failed` or `healing_timed_out` follows, the last after fifteen minutes. A completed event carries the stated decision or null, never an inferred one.

## What survives a rebuild

Corrections live beside the source, not in the build. `REVIEW.md` is authoritative and overrides `FLOW.md`: every stage reads it, its hash is sealed into the job, and pass 2 sees it. `flow_patch` appends a dated line under its Amendments heading whenever a binding value changes. `compilation-notes.md` is the compiler's durable memory of decisions, sample paths and pitfalls, and holds the coverage evidence for the current source hash. `build-info.json` keeps the acceptance contract so a re-accept repeats the same cases, and each accepted build snapshots a changed source into `backups/<stamp>.FLOW.md`. A structural change gets a fresh compile job; a focused correction resumes the original under `flowdown-revise`.

## Related

- [Flowdown overview](README.md)
- [Language reference](language.md)
- [Triggers and providers](triggers.md)
- [Flow tools and runtime methods](tools.md)
- [Flowdown lint rules](../reference/flowdown-lint-rules.md)
- [Jobs and orchestration](../subsystems/jobs.md)
- [Flows](https://docs.1p.dev/parts/flows/), the customer page this explains
- [Write your first flow](https://docs.1p.dev/guides/first-flow/)
