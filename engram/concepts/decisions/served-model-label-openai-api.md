---
created: 2026-08-21
updated: 2026-08-21
---
# The OpenAI-compatible API names the model that served the turn

Issue #489, shipped 2026-08-21 across `9ced31a7c` (non-streaming), `a21e2be8c` (the dispatch writer) and `f0daf651e` (per-chunk streaming plus the bare-id widening).

Operator ruling, verbatim: **"yes it should say what served the turn"**.

## What changed

- The `model` field on both surfaces (`/v1/chat/completions` and `/v1/responses`) now reports the model that actually answered, composed as `${provider}/${model}` from what the run reported.
- **Bare ids are widened.** Operator, verbatim: "we should report the full provider/model format that most systems use". A caller sending `gpt-4` gets back the qualified id of whatever served.
- **Streaming labels per chunk.** Operator, verbatim: "just return the last model that served the request - if there's a gap, that's fine - it cant be helped easily".
- Agent aliases (`agent:<id>`) and `proxy` are a different namespace and are untouched.

## Why the issue body's own suggestion was wrong

The `model` field was the **caller's raw bytes**, proven live by trailing whitespace surviving a 200 while routing plainly normalised the id. And the served id is **bare** (`usage_events` holds `echo-16k` while the response held `player-one-dev-fake/echo-16k`), so copying the served id into the field would have changed a public field's vocabulary and broken round-trip. **The label has to be composed**, not copied from either side.

## The streaming problem, and how the ruling resolved it

The role chunk is written from inside the event subscription on the first assistant delta, and SSE ordering requires it to precede every content chunk. So "defer the role chunk until the model is known" defers the whole stream, which is a real regression for voice first-token latency. Nothing observable carries the model at delta time.

Two accepted limitations were documented on the issue **with the operator's reasoning**, and the reopen bar explicitly excludes both, so nobody "fixes" a settled decision in six months and pays latency for it:

1. **The early-chunk gap.** A client reading only an early chunk during a mid-stream switch sees the earlier model. Any correction mechanism, buffered first chunk or scheme to hide the gap is **explicitly forbidden**: the operator has bought that gap.
2. **The two-model usage mismatch.** On a two-model turn we bill both models while the response reports the finisher's tokens. Accepted, not fixed.

## The standalone finding: a turn can be served by two models

`stripTrailingFailedAssistantMessages` plus `continueFailedTurn`, with no guard stopping the walk after first output. Proven live: five chunks labelled `player-one-dev-fake/echo-16k`, then one chunk labelled `openai-codex/gpt-5.6-terra` carrying the answer, with the walk agreeing underneath.

**Anything assuming "one turn, one model" is suspect**, including the routing card and the context-usage divisor.

Three things were settled by execution rather than reasoning, and none was defective:

- `agentMeta.usage` does **not** accumulate across a pre-fallback attempt. The accumulator is per runner invocation and a model change is a new invocation.
- The change **removed** an incoherence rather than adding one: before it, `model` named a possibly-never-run model while `usage` was the finisher's.
- **No unbilled spend from the walk.** The walk discards a failed attempt's usage, but billing does not read the walk: `recordSessionTurn` writes one row per assistant message, so a failed-with-usage attempt is recorded against its own model.

## The seam discipline that paid twice

`AgentRunContext` is shared with the ruling-27 surface, so the seam was agreed **in writing** before implementation. It paid for itself twice:

- The canon owner sent three correctness cases ahead of contact, the load-bearing one being whether the walk can continue after assistant output has been emitted. It can, which meant attempt-start recording would have **moved the lie** rather than fixed it.
- Their "mutate, never register" rule caught a test that passed against unwired code: **`registerAgentRunContext` merges only a hard-coded list of known fields, so registering a new field silently does nothing.** The first surface test registered a pair twice, neither took, and it still passed its first assertion because the fallback happened to equal the expected value.

## Adjacent, filed not fixed

- **#533**: an unknown qualified model returns HTTP 500 `api_error` where the emulated API uses 404/400 `model_not_found`. 500 reads as retryable, so a typo earns a retry storm.
- **#534**: [failed attempts leave no usage record](../problems/interrupted-stream-usage-invisibility.md).

## Related

- [Ruling 27](every-usable-account-before-next-model.md)
- [Interrupted streams are invisible to accounting](../problems/interrupted-stream-usage-invisibility.md)
