# The scriptable fake provider is `player-one-test-harness`, extended

2026-09-06, lane `fake-provider-scriptable`.

## The decision

There is one scriptable model fixture, `player-one-test-harness`, and it was extended rather than replaced. A third provider was considered and rejected: the harness already runs in process over loopback with no credential, is credentialled by provider name in `model-auth.ts`, takes per-session scenarios of ordered steps, and records every request it serves. A new provider would have been a second copy of all of that.

`player-one-dev-fake` is unchanged. It serves its `dev-fake-*` agents, their Model Router pins, its legacy message grammar and the compaction acceptance script. New protocol, timing, failure and recording behaviour goes to `player-one-test-harness`, where the output cap is honoured and the recording is first-class.

## What the harness can now do that it could not

- **`chunks: N`** on a text step: exactly N streamed pieces, spaced by `chunkDelayMs`. Before this the count was a property of the text (a whitespace split), not of the test.
- **The mid-turn pause.** Steering injects at the next tool-call seam -- pi drains a steered message after the current turn's tool calls finish, immediately before the next model call -- so a delivery made while a request is in flight lands in the *next* request. `midTurnPauseSteps({ durationMs })` builds the pair that expresses this: a `tool_call` held open for the pause (the seam), then `echo_new_messages`, which replies with the messages this request carries that the previous one did not. That reply is the proof a steer or a team-chat delivery reached the model, in the model's own words, with no timing guess and no real model in the loop.
- **`malformed_body`**: a 200 the client cannot use -- `invalid-json`, `wrong-schema` or `empty`.
- **`fail.retryAfterSeconds`**: `Retry-After` on one response with nothing held down, which is the instrument for a retry that must *succeed* on the second attempt. `cooldown` remains the instrument for a provider that stays refused; they are different tests and were the same step before.

## Reading what the model was handed, from the provider's side

`sessions.harnessRequests.list { key, limit }` and `sessions.harnessRequests.read { key, id }`, both `operator.admin`, are `sessions.modelCopy`'s twin: same session key, same bound (20 by default, 100 at most), the same `projectModelCopyMessages` projection and the same diagnostic redaction, so a credential-shaped field is dropped and image data becomes a digest and a byte count. In a test the same store is read through `listTestHarnessRequests` / `readTestHarnessRequest` in `runtime/src/agents/test-harness/captures.ts`.

The difference from the model copy is that nothing has to be switched on first: the harness records what it receives, always. The RPCs answer `enabled: false` when the provider is not enabled in that runtime, which is a different fact from a session that made no requests, and they say so rather than returning an empty list.

## Two things that would have been wrong

The echo diffs against the previous capture, so it is computed **before** the current request's capture is recorded: `recordCapture` pushes into the stored array, and afterwards "the previous request" is this one.

A shakedown addition about a provider payload belongs in the **shakedown** skill's team-chat lane, not in `shakedown-scenarios`. A scenario there names no tool, no field and no verdict by design; a fixture assertion is a probe by that skill's own definition. The lane table also forbids dispatching a probe to a harness agent, and the exception is stated where it is made: the harness is the instrument, not the subject, and every assertion is about the payload it recorded.
