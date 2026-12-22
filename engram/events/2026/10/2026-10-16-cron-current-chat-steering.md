> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A scheduled task bound to a chat: steering closure and the stale queued run

The 2026-10-16 shakedown on dev-host (4.0.3-dev at 76232b223) had two one-shot cron jobs bound to the driver's chat (`sessionTarget: "current"`, stored as `session:<chat key>`) fail with "cron: job execution timed out" at their 60 s limit, while an isolated one-shot in the same window passed. The two failures had different causes. Neither was the cron executor missing the run's completion.

## How a current-chat job runs

`normalize.ts` stores `current` as `session:<chat key>` at creation. `gateway/server-cron.ts` (`runIsolatedAgentJob`) then calls `runCronIsolatedAgentTurn` with the chat's own session key, so the run queues on that chat's session lane (`session:<chat key>`) like any other turn in the chat. Its run id is the chat's session id (`cronSession.sessionEntry.sessionId`). The job's timeout counts from fire time and includes the wait for the lane; that start point is a product decision and was left alone.

## Finding 1: the run took the chat's other messages mid-turn (job 12d7abaa, chat idle)

- 08:32:30 fired; queued 10.9 s behind the chat's previous turn; started 08:32:40.9. In the same tick an armed steer (a message held from the previous turn, `steering-armed.ts`) entered it.
- 08:32:53.58 the agent posted the job's exact requested reply. 08:32:53.59 and 08:33:15 teammate messages arrived as `player-one.mid_turn_message` entries inside the job's run, and the agent worked on them (three `oc_cron` calls).
- 08:33:30 the job's 60 s timeout aborted the whole run: job recorded failed and disabled, and the teammate messages were cut off with it.

Fix (commit bcd3cf30af): a run handle's `closedToSteering` now names a reason, `owner-turn` or `scheduled-task` (`EmbeddedRunSteeringClosure`, `pi-embedded-runner/runs.ts`). `runEmbeddedPiAgent` takes `closedToSteering` and the attempt sets it on the handle; `cron/isolated-agent/run.ts` passes `scheduled-task` when the job's `sessionTarget` starts with `session:`. Messages to the chat during the job's run are refused as an authority refusal (`origin_mismatch`), not armed, and take their own turn after it, as for an owner turn. Isolated and hook runs stay open, so their own subagents can still report into them. The refusal log lines read `reason=scheduled_task` and `reason=origin_mismatch (scheduled task)`; the owner-turn lines are unchanged (`(owner turn)` is grepped by the shakedown checks).

Still open: a steer armed before the closed run started is re-offered every 50 ms (`ARMED_STEER_SWEEP_MS`) and refused until the run ends or 120 s pass, one debug line per refusal. The message is still delivered as its own turn.

## Finding 2: a run that timed out in the queue still started (job d75af612, chat busy)

- 08:27:30 fired into a chat busy with a 23-minute turn and queued on its lane. 08:28:30 the job's 60 s timeout fired while it was still queued; the job was recorded failed and disabled, which is right.
- 08:29:31 the chat turn ended after 120.9 s of lane wait, and the stale run started anyway with its abort already fired. It wrote the job's prompt into the chat, the attempt aborted at once (`timedOut=true`), the runner threw `FailoverError` "LLM request timed out.", and the cron runner's pre-dispatch check (`throw new Error(abortReason())`) then failed the other four fallback candidates as "timeout" too. Model fallback's terminal lifecycle error (deferred by the cron runner, flushed by `releaseTerminalFailure`) reached the chat as "⚠️ The provider did not respond in time. Every attempt timed out."

Fix (the commit after bcd3cf30af): the cron runner arms the runner's existing opt-in withdrawal (`withdrawSignal`, disarmed for every other run type on purpose, see the comment at the end of `runEmbeddedPiAgent`) with the job's own abort signal. The session lane removes the queued run the moment the job times out or is stopped (`lane task withdrawn` in the log), and `runEmbeddedPiAgent` also refuses a withdrawn turn that got past the session lane but waited on the global lane or for a turn slot, before any session, transcript or model is touched. The cron runner turns `CommandLaneWithdrawnError` into an AbortError whose words read as no timeout (`stopFallbackOnWithdrawal`), so model fallback rethrows it at once (`shouldRethrowAbort`), and when the job was aborted before its run's lifecycle started it returns the abort reason without emitting a lifecycle error, so nothing is posted in the chat. The cron service keeps the job's timeout failure, as before.

Did the fake timeouts hurt provider or account health? No. `timeout` has `benchesProfile: false` and `rotationWorthy: false` in `canon/reason-policy.ts`, so the account-failure reporter records nothing on the auth profile, and the model-fallback walk records route health only for `model_not_found`. The `"profileFailureReason":"timeout"` in the `embedded_run_failover_decision` log line is a display fallback (`run/failover-observation.ts`: `timedOut` reads as "timeout"), not what was recorded. The harm was the chat entry, the prompt written into the chat, and the noise of five `candidate_failed` rows.

## Also seen, not fixed

- Every current-chat cron run in a chat uses the chat's session id as its run id, so they share run contexts and the per-run durable error key (`<runId>:system-error`). The 12d7abaa failure posted no error entry in the chat, probably because d75af612 had already used that key.
- In a run that times out mid-turn (finding 1's shape), the pre-dispatch check still walks the remaining candidates as fake "timeout" failures.
- `runCliAgent` (CLI providers) has no withdrawal.

## Reading the evidence on dev-host

Gateway log: `/tmp/player-one/player-one-YYYY-MM-DD.log` (JSON lines, `_meta.date` in UTC). Grep the job id for fire and timeout lines, then the window for `lane enqueue`, `lane wait exceeded`, `armed steer entered a run`, `embedded run start`, `model_fallback_decision` and `chat-lifecycle`. The chat transcript is the session's `.jsonl` under the agent's sessions directory; `player-one.mid_turn_message` entries mark steered messages.

## Current retrieval

- [scheduling and webhooks (jobs bound to a chat)](../../../concepts/projects/scheduling-and-webhooks.md)
- [mid-turn steering (which runs take a steer)](../../../concepts/decisions/mid-turn-steering.md)
