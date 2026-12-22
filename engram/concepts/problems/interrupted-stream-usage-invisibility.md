---
created: 2026-08-21
updated: 2026-08-21
---
# Partial generations are invisible to our accounting

Issue #534, filed 2026-08-21 as a **visibility** defect, deliberately not as a billing defect. Open.

## The measurement

Forced with a genuine two-model turn on dev-host, using the dev-fake provider's new mid-stream failure mode: three failed attempts, each emitting two content frames, so partial output was generated three times. `usage_events` gained **exactly one row for the whole turn** and zero rows for the three failures.

## The mechanism, and why it changes the shape of the defect

This is **not** "we receive usage and discard it". **A dying stream never sends a usage frame at all**, because usage rides the final chunk. The gateway has nothing to record, and `recordSessionTurn`'s zero-token guard is right about the nothing it is given.

The visibility half is a **protocol property, not our bug**: OpenAI's own API reference warns the final usage chunk may never arrive on an interrupted or cancelled stream, and Z.AI, Moonshot and Ollama all document usage as final-chunk-only.

## The commercial question, answered by research

Eight providers checked against official documentation only.

**Anthropic states it plainly:** "You're billed only for successful API calls... Failed requests aren't charged... If your client disconnects or times out in the middle of a request that was on track to succeed, that request is still charged." The rule turns on whether the request was **on track to succeed**, not on whether we received the output, and it does not say how much.

**Not one provider anywhere states that interrupted generations are free.** OpenAI is silent on both surfaces, with four developer-forum threads asking this exact question and none carrying a staff answer. xAI is silent on cancellation. Gemini is half-silent: 400 and 500 are not charged, but a mid-stream failure happens after a 200. Z.AI, Moonshot, Ollama and Bedrock say nothing, and AWS holds no per-request line items, so an interrupted request cannot be reconciled after the fact.

**The sharpest case is the common one, and it is not the fallback.** A client disconnect is unambiguously charged, so every time a user presses stop on a streaming reply, and every time our own fallback walk abandons a stream, **we are the client disconnecting from a request that was on track to succeed.** The stop-button path runs through `openai-http.ts`'s `req.on("close")` / `closeStream`: the run aborts, no usage frame arrives, it records as zero. Far commoner than the fallback case, so the number is not a rounding error.

## The proposal, recorded and deliberately not built

An **estimated** row, marked estimated in schema, rollups and every surface.

The research changed its shape from "estimate both sides" to something cheaper and more honest: **record the provider's own input count and estimate only what we received.** Anthropic and Bedrock give `input_tokens` in `message_start` before generation, which is the larger number on a long conversation and cannot be interrupted. xAI's native SDK carries a running cost on every chunk. Moonshot's own docs tell callers to use their token-estimation API when no usage block arrives. Bedrock model invocation logging records token counts server-side per requestId and may hold authoritative numbers for an interrupted stream, which is worth one experiment before any estimator is written.

**The caveat is the reason it is not built: an estimate silently becoming an invoice line is worse than no line, and an untraceable number is not an improvement on a missing one.** Whether to build it needs the operator.

## The instrument this required

The defect could not be constructed until `3347c4830` added mid-stream failure modes to the dev-fake provider (stream-error and stream-drop, flush before destroy, no usage frame, no `[DONE]`). Before that the fake could only fail **before** first output, so the drill built to test burned-then-failed spend proved nothing.

The instrument paid for itself in one window, doing two jobs: the first live proof of [#489](../decisions/served-model-label-openai-api.md) on a genuine fallback, and this measurement.

## Related

- [The served-model label](../decisions/served-model-label-openai-api.md)
- an internal note
