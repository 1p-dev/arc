# auto-yield-after-tools-load

- **Source**: `src/agents/pi-embedded-runner/run/attempt.ts`
- **Status**: Active -- source-level patch in an earlier fork

## What

Lets a plugin tool end the current attempt via the SAME path as the built-in `sessions_yield` tool, without the model having to emit a bare `NO_REPLY`. `runAttempt` publishes a per-session trigger on `globalThis.__g1_sessionYieldTriggers`. Calling the trigger runs the existing `onYield` logic, so the attempt ends as a clean yield, not an error. For transient `heartbeat` and `cron` runs, the trigger also returns `{ resumeTask }` with the exact current prompt because that input is not otherwise durable across the continuation. The trigger is registered under both the real and sandbox session keys and is deleted in the attempt's `finally`.

## Why

`tools_load` (in our plugin) attaches new tool schemas for the rest of a
session, but the tool list is locked per attempt (`effectiveTools` is built once
and handed to the provider stream). To pick up the new schemas the runtime must
start a NEW attempt, which only happens via an auto-bump continuation — and that
continuation can only fire once the current attempt ends. An attempt ends only
when the model emits a turn with NO tool calls (the bare `NO_REPLY`, which is
purely cosmetic — `SILENT_REPLY_TOKEN` in `src/auto-reply/tokens.ts`).

Some models never emit a bare `NO_REPLY`. grok-4.3 has an overwhelming bias to
keep calling tools: in a live session (tenant <tenant>, session b786f65b) it
spun for 24 turns of `exec` echoes ("Mounting...", "Website ready") instead of
yielding, so the continuation never fired and `host_site` was never callable.
gpt-5.5 honours `NO_REPLY` and works.

An eval (`.local/xai-noreply-eval.mjs`) replayed the exact decision point against
live grok-4.3: no wording fixed it (0/8 across six wordings + a system-prompt
mandate), but giving the model a tool to CALL to yield worked 8/8. The runtime
already has such a path — `sessions_yield`. This patch exposes it to plugin tools
so `tools_load` can yield directly, with NO model cooperation at all.

## What it patches

Target: `src/agents/pi-embedded-runner/run/attempt.ts`.

1. A `let yieldTriggerCleanup` declared alongside the other yield-state locals
   (`yieldDetected`, `yieldMessage`, ...).
2. After `abortSessionForYield` / `queueYieldInterruptForSession` are assigned, register a trigger closure on `globalThis.__g1_sessionYieldTriggers` keyed by `params.sessionKey` and `sandboxSessionKey`. The closure no-ops if `yieldDetected` is already set, and returns the exact current prompt as `resumeTask` for transient `heartbeat` or `cron` attempts.
3. In the attempt's `finally`, call `yieldTriggerCleanup?.()` so a later attempt
   on the same session does not call into this attempt's disposed abort
   controller.

Reuses the `"sessions_yield"` abort reason, so every downstream handler is
unchanged: the clean `createAbortedStreamResponse` (renamed from
`createYieldAbortedResponse` on 2026-07-07 when its streamFn guard was widened
to short-circuit on ANY tripped run-abort signal, not just sessions_yield),
`stripSessionsYieldArtifacts`, `persistSessionsYieldContextMessage`, and the
`yieldAborted` branch that treats the abort as a clean stop rather than an
error. No new UI state, no error bubble.

## Signal contract

- **Publisher**: this patch, in `runAttempt`. Installs the per-session trigger
  on `globalThis.__g1_sessionYieldTriggers` for the life of the attempt and
  removes it in `finally`.
- **Consumer**: `plugin/src/tools/tools-load.ts:scheduleAutoBump`. When a load adds new tools and schedules the auto-bump, it synchronously calls `globalThis.__g1_sessionYieldTriggers.get(sessionKey)?.(message)` right after `markAutoBumpPending`, before the `setImmediate` that delivers the `[[oc:tools-loaded]]` continuation. The synchronous call mirrors how the `sessions_yield` tool fires its own `onYield` from inside `execute`. When the trigger returns `resumeTask`, the plugin adds it to the continuation JSON so the next attempt resumes that exact transient task instead of an older user message.
- **Ordering**: the abort signal is set synchronously; the continuation is
  queued in the same tick via `setImmediate`; the provider stream notices the
  abort on its next turn and ends the attempt; the queued continuation then runs
  with the new tools attached (it waited on the session lock, released in
  `finally`). Same sequencing as the old NO_REPLY path, minus the model.
- **Fallback**: if the trigger is absent (older fork without this patch), the
  plugin call is a no-op and the NO_REPLY path still works for compliant models.

## Removal trigger

If upstream OpenClaw adds a first-class way for a tool to end the current
attempt (a tool-result directive like `endTurn: true`, or a plugin-tool yield
hook in the tool execution context), switch `tools_load` to that and drop this
globalThis bridge. As of the current base tag no such mechanism exists; the only
built-in attempt-ender is the `sessions_yield` tool's `onYield`, which this patch
re-exposes.
