---
created: 2026-04-12
updated: 2026-04-12
---

# Flowdown engine architecture v1

The locked architecture for the Flowdown execution engine, established during a two-day design push (2026-04-11 -> 2026-04-12). Source of truth for the build: an internal plan (commit `cb69edd`).

See also: [Flowdown engine tool concept](../tools/flowdown-engine.md), [Flowdown project](../projects/flowdown.md).

## Core split: engine owns control flow, LLM owns step prose

The LLM is dispatched **one step at a time** with a full authoritative context packet. It executes the step's prose using its normal tools, then reports the outcome via a single `flow_state` tool call, and stops. The engine applies the outcome to run state, picks the next step, and dispatches again with a fresh `dispatchId`.

The LLM never picks the next step itself. It is a step executor, not a flow interpreter. This split is what makes flows strict and auditable: the model cannot drift off-script, skip steps, or misinterpret control flow.

## `flow_state` tool shape

Single tool with a discriminated-union schema. Valid actions:

| Action | Meaning |
|--------|---------|
| `complete` | Step finished successfully; optional `result` and optional `branchId` |
| `fail` | Step failed; engine consults error handling |
| `wait` | Step needs external input (timer or operator); optional `scratchpad` |
| `return` | End sub-flow with a return value |
| `stop` | Deliberate termination (not an error) |
| `log` | Emit a log entry, continue execution |

**Branch semantics (Option A):** `branch` was folded into `complete` with an optional `branchId` annotation. The LLM executes the matched branch's prose inline as part of the current step, then reports `complete` with a `branchId` tag so the engine can follow any GOTO inside that branch and log `branch_taken`. Rejected alternatives included a separate `branch` action (Option B) and verbatim branch-text matching (fragile).

**STOP is NOT an error:** STOP is deliberate termination. The engine does NOT fire `ON ERROR` or `On Flow Error` on STOP. Only `fail` paths trigger error handling. An earlier draft incorrectly treated STOP as an error path -- caught by reviewer and fixed.

## Dispatch identity

Every engine entry point requires `runId + dispatchId`. Stale `dispatchId` produces a hard rejection (`{acknowledged: false, stale: true}`). Every retry and every WAIT+wake mints a fresh `dispatchId`. This cleanly prevents cross-run mutations and stale-turn mutations without any session correlation heuristics.

Earlier drafts inferred run identity from session metadata (open-ended). Replaced by explicit identity on every call.

## Per-run mutex and transactional applyTransition

Every mutating engine entry point (`flow_state`, timeout wake, child completion, cancel, recovery) takes a **per-run mutex** and applies one transition inside one **SQLite transaction**:

1. Acquire lock
2. Reload row FOR UPDATE
3. Validate (stale dispatchId check, state machine guards)
4. Append events to `flow_events`
5. Update snapshot in `flow_runs`
6. Emit `domain_events` invalidation
7. Commit
8. Release

This is non-optional. An earlier draft had no explicit serialisation around transitions -- a reviewer flag that would have produced lost-update bugs identical to the job orchestration bug already encountered.

## Workspace-local scope

A run resolves flows only from its own workspace's `flows/` directory. Sub-flows resolve against the parent's workspace. No public cross-workspace registry, no first-wins collision policy, no global pool.

Earlier drafts introduced an aggregated public registry across all workspaces. This contradicted "workspace-local scope" and was dropped entirely.

## stepScratchpad

Some real flows have **multiple WAITs per step** (e.g. urgent-request-routing's "Extended hours routing", content-review-cycle's "Initial quality check"). Across those waits the LLM needs to remember step-local state: the jobId it spawned, a phase marker, a draft between approval and send.

Added `FlowStepState.scratchpad` field. The LLM sets it via `flow_state({action: "wait"|"fail", scratchpad: {...}})`. On the next dispatch of the same step, the context includes `stepScratchpad`. Cleared when the step reaches any terminal status.

Without this, the LLM would rely on session conversation memory alone -- fragile across context compression, long-run memory degradation, and tool-result ordering ambiguity.

## Retry with delay

Real flows write `RETRY up to 2 times with a 10-minute gap`. The parser now extracts `retryBudget` AND `retryDelayMs` from RETRY keywords alongside `maxCount`. The engine schedules a suspended wait between attempts using the same wake machinery as WAIT, so retry delays survive restarts.

Parser recognises: `with a <N> <unit> gap`, `with a <N> <unit> delay`, `<N> <unit> apart`. Units: seconds, minutes, hours.

## Operator waits

Engine-owned, not chat-listener. Flow:
1. LLM calls `flow_state({action: "wait", waitFor: "operator_response", question: "..."})`
2. Engine persists `waitState.prompt`
3. UI renders a durable response card bound to the suspended run
4. Operator answers via `flowdown.respondToWait({runId, dispatchId, answer})`
5. Engine validates, writes `operator_responded`, re-dispatches the same step with `operatorResponse` injected into context

Earlier draft used a `ChatOperatorChannel` that listened to the next free-form user message. Dropped: mis-correlates replies when normal chat continues or two runs wait simultaneously.

V1 ships with only this in-product response card. Email/Telegram/Slack channels are interface-ready but unimplemented.

## Sub-flows (stack)

- Stored via `parentRunId`, `callerStep`, `depth` on `flow_runs`
- MAX_DEPTH = 5, enforced at spawn time
- Runtime cycle detection walks the parent chain
- Sub-flow runs on the parent's agent (v1)
- Fresh context for child (no parent state leakage), plus a small "called by" metadata block
- `runFlowInputs` convention: parent reports `flow_state({complete, result: { runFlowInputs: {...} }})` to provide child inputs
- Cascade-cancel on parent terminal-error transitions
- Sub-flow return value injected into `parent.steps[callerStep].latestResult.runFlowResult`

## Dropped: `flow_step_attempts` table

Earlier plan included a `flow_step_attempts` table. Dropped. Attempt history is derived from `flow_events` (append-only audit log). Simplifies the schema and removes a redundant write path.

## Reviewer issues resolved before locking

Six correctness issues flagged and all resolved:

1. Workspace discovery contradicted itself (said local, then introduced public registry) -- fixed by deleting the public registry
2. Run identity was open-ended (inferred from session metadata) -- fixed with explicit `runId + dispatchId` on every `flow_state` call
3. ASK OPERATOR was inconsistently owned -- fixed with engine-owned wait + dedicated gateway method
4. No explicit serialisation around transitions -- fixed with per-run mutex + transactional applyTransition
5. Branch selection by verbatim text -- fixed with stable branchIds from a parsed branch map
6. STOP treated as an error -- fixed, STOP is terminal non-error

## What is NOT in v1

Inline execution mode, dry-run mode, generic event-driven WAIT, pause/resume, parallel sub-flows, cross-workspace flow discovery, cross-agent sub-flow dispatch, email/Telegram/Slack operator channels, per-flow retention policies, per-step timeout overrides, event-based triggers, cron triggers, auto-start from Trigger section, dedicated live subscription API.

## History

- 2026-04-12: architecture locked after two-day design push; six reviewer issues resolved; Option A branch semantics chosen; stepScratchpad and retry-with-delay added after example trace review
