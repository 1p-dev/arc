---
name: trigger-debugging
description: Diagnose Flowdown triggers and providers when automatic runs do not fire, fire too often, stay in draft, fail approval, emit bad events, or do not start the expected accepted flow build.
metadata:
  openclaw:
    emoji: "\U0001F9ED"
    always: false
disable-model-invocation: true
---

# Trigger Debugging

Use this skill when a Flowdown trigger or provider is not behaving as expected.

Do not guess from the `FLOW.md` alone. Debug the runtime chain from source to provider event to accepted flow run.

## Runtime Chain

An automatic run needs every link:

1. `FLOW.md` has a clear plain-English `## Trigger`.
2. The flow has an accepted compiled build.
3. A provider exists for the external source.
4. The provider is approved and active.
5. The provider emits a declared event type.
6. A trigger subscription matches the provider event.
7. The accepted flow build is not stale compared with the current source.
8. The flow artifact starts and completes or reports a run error.

Debug in that order.

## First Checks

Use these methods before editing files:

- `flow.providers.list`
- `flow.providers.approval`
- `flow.providers.runs`
- `flow.events.list`
- `flowdown.triggers.list`
- `flowdown.triggers.testFire`
- flow build/status methods for the target flow
- flow run list/detail methods for started runs

If the UI is available, the Triggers tab and provider approval drawer show the same evidence. The UI is not required.

## Common Failure Shapes

### Provider is still draft

Symptoms:

- Events are recorded with draft/drop state.
- No flow run starts.
- Approval checks may show blockers.

Fix:

1. Run `flow.providers.approval`.
2. Fix blockers.
3. Explain evidence to the operator.
4. Activate only after explicit operator approval.

### Provider has no successful sample

Symptoms:

- Approval is blocked on dry-run sample.
- Provider code may not have been run under the provider runtime bridge.

Fix:

1. Call `flow.providers.sample`.
2. Poll `flow.providers.runs`.
3. Read stdout, stderr, and `lastError`.
4. Fix provider code or setup.
5. Run approval again.

### Provider emits an undeclared event

Symptoms:

- `flow.events.emit` fails or event is rejected.
- Event type is absent from `PROVIDER.md`.

Fix:

- If the emitted event is correct, add it to `eventTypes`.
- If the emitted event is wrong, fix provider normalisation.
- Re-run sample and approval.

### No matching flow trigger

Symptoms:

- Event audit says no matching flow trigger.
- `flowdown.triggers.list` does not show the expected flow.

Fix:

- Check that the flow trigger prose names the same business event.
- Re-register the flow if the source changed.
- Keep provider identifiers and event payload details out of `FLOW.md`; use hints only if needed.

### Accepted build is missing or stale

Symptoms:

- Trigger is matched, but dispatch refuses to start.
- Error mentions no accepted build or source hash mismatch.

Fix:

1. Lint the current `FLOW.md`.
2. Compile a new artifact.
3. Accept the build.
4. Test-fire the trigger.

Do not fall back to the removed interpreter.

### Provider starts too many runs

Symptoms:

- Many events arrive quickly.
- Rate limit or circuit breaker warnings appear.

Fix:

- Disable the provider or use the kill switch first if cost or side effects are at risk.
- Check dedupe key logic.
- Check provider state cursors.
- Check rate limits.
- Explain the incident to the operator before reactivation.

## Safe Debugging Rules

- Never activate a provider to "see what happens" without approval.
- Prefer dry-run sample and test-fire before active events.
- Never paste secrets into chat, logs, emitted events, or build reports.
- Do not edit `FLOW.md` to add payload details or runtime state.
- Do not change business trigger meaning just to make matching easier.
- If disabling active providers, tell the operator what automation is paused.

## Operator Explanation

When reporting, use this shape:

- What link in the chain failed.
- Evidence from provider runs, event audit, trigger subscriptions, or flow runs.
- Whether the issue is provider code, external setup, flow source, accepted build, or runtime dispatch.
- What was changed.
- Whether the provider is active, draft, or disabled now.
- What the operator should expect on the next real event.
