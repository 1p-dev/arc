// Silent-exit reminder: when a worker subagent's session ends with a task
// still claimed and no terminal verb called (task_complete / task_fail /
// task_drop), inject one follow-up turn nudging the worker to close the task.
//
// Background: workers occasionally end a run mid-task without calling any
// terminal verb (the LLM emits a progress line then produces no further
// tool_use, e.g. "Reading the verified plan..."). The task stays
// `claimed`, the coordinator only notices via job_status polling and the
// recovery ladder fires a task_fail + task_retry -- burning ~4-5 min on
// the retry path. One free reminder turn often gets the worker to close
// the task cleanly, saving the retry cost.
//
// Hooked on `subagent_ended`. Reuses the auto-bump suppression marker so
// the announce that would otherwise post a misleading "task completed"
// event to the parent is suppressed for THIS run-end. The next run-end
// (the reminder turn's own end) announces normally with the real
// task_complete/task_fail result.
//
// State lives on globalThis because Player One evaluates the plugin export
// twice per runtime start (hooks context + runtime context); module-local
// state would split across two closure scopes and the dedup would be
// broken. See engram/concepts/problems/player-one-plugin-double-evaluation.md.

import { randomUUID } from "node:crypto";
import { isStopAbortReason } from "../../agents/abort-reason.js";
import {
  clearAutoBumpPending,
  markAutoBumpPending,
  peekAutoBumpPending,
} from "../../agents/announce-suppression/auto-bump.js";
import { peekRecentSessionAbort } from "../../agents/session-abort-record.js";
import { reportOriginFor } from "../../agents/turn-origin.js";
import { standingWorkerStop } from "../../jobs/lifecycle/worker-stop-state.js";
import { findClaimedTasksForSession } from "../../jobs/store/task-sessions.js";
import { workerStatusFromHookOutcome } from "../../jobs/store/worker-ledger.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { extractGatewayChannelFromSessionKey } from "../../routing/session-key-channel.js";
import { type InputProvenance, runtimeNoticeInputProvenance } from "../../sessions/input-provenance.js";
import { isOperatorEngaged } from "../../sessions/operator-engagement.js";

/**
 * Marker prefix for the reminder message. Mirrors `[[oc:tools-loaded]]`
 * from the auto-bump path so the UI / consumers can recognise system-
 * injected continuations as a class (different from user input).
 */
const REMINDER_MARKER = "[[oc:silent-exit-reminder]]";

interface ReminderEntry {
  remindedAt: number;
  taskId: string;
}

/**
 * "Already reminded" tracker. Per sessionKey: if the worker silently
 * exited a SECOND time after the reminder, do NOT re-inject; let the
 * coordinator handle it via its existing recovery ladder. The map is
 * scoped to globalThis so both plugin-evaluation contexts share state.
 */
const REMINDED: Map<string, ReminderEntry> = ((globalThis as Record<string, unknown>).__g1_silentExitReminded ??=
  new Map<string, ReminderEntry>()) as Map<string, ReminderEntry>;

/**
 * Reminder entries auto-expire after this window so stale state from a
 * long-dead session can't suppress a future legitimate reminder if the
 * same sessionKey is ever reused. 30 minutes covers realistic worker
 * recovery windows without leaking forever.
 */
const REMINDED_TTL_MS = 30 * 60_000;

interface ReminderDeps {
  subagentRun: (params: {
    sessionKey: string;
    message: string;
    deliver: boolean;
    idempotencyKey?: string;
    channel?: string;
    inputProvenance?: InputProvenance;
  }) => Promise<{ runId?: string }>;
  logger: { info: (msg: string) => void; warn: (msg: string) => void };
}

/**
 * Is this run end a stop's doing, or the end of a turn of a worker a stop
 * still stands on? Then it is no silent exit, and the reminder would
 * contradict the stop. Three witnesses, since no one of them sees every stop:
 *
 * - a standing stop (`worker-stop-state.ts`): the ledger row is cancelled, or
 *   the session row is halted. This also covers a later turn of a stopped
 *   worker, one a timer or a callback started, until a job resume or its
 *   manager lifts the stop.
 * - the hook's own verdict: a killed, reset or deleted session, which the
 *   ledger hook records as cancelled a moment after this one runs.
 * - the stop the gateway queued for this very run (`session-abort-record.ts`):
 *   the operator's Stop, which halts nothing, and a manager's stop whose halt
 *   has not reached the session row yet. Matched by run, so a stop does not
 *   speak for a later turn of the same session. The ids are the same one: a
 *   spawned run is registered under the run id the gateway answers with, and
 *   a later turn re-registers the session's run under its own
 *   (`gateway/session-subagent-reactivation.ts`).
 */
function stopBehindRunEnd(sessionKey: string, event: { runId?: string; outcome?: string }): string | undefined {
  const standing = standingWorkerStop(sessionKey);
  if (standing) {
    return standing;
  }
  if (event.outcome !== undefined && workerStatusFromHookOutcome(event.outcome) === "cancelled") {
    return event.outcome;
  }
  const abort = peekRecentSessionAbort(sessionKey);
  return abort && abort.runId === event.runId && isStopAbortReason(abort.reason) ? abort.reason : undefined;
}

async function handleSubagentEnded(
  event: { targetSessionKey?: string; runId?: string; outcome?: string },
  deps: ReminderDeps,
): Promise<void> {
  const sessionKey = typeof event.targetSessionKey === "string" ? event.targetSessionKey : "";
  if (!sessionKey) {
    return;
  }

  // Skip auto-bump preamble run-ends. tools_load already scheduled a
  // follow-up; the worker will get a fresh turn with the loaded tools.
  // Using peek (non-consuming) so the announce-suppression check that
  // fires moments later still sees the marker. If we consumed it here,
  // the false "tools_load completed" announce would fire to the parent.
  if (peekAutoBumpPending(sessionKey)) {
    return;
  }

  // Skip when the operator is driving the worker directly. A real user
  // message in the session's transcript means the worker's run-end is
  // a response to the operator, not a silent exit. The operator owns
  // the conversation -- don't nag the worker on top of them. Recovery
  // re-arms automatically when the engagement window expires (~10min
  // of no operator messages).
  if (isOperatorEngaged(sessionKey)) {
    deps.logger.info(`silent-exit-reminder: skipping ${sessionKey} -- operator engaged`);
    return;
  }

  let claimed;
  let stop: string | undefined;
  try {
    claimed = findClaimedTasksForSession(sessionKey);
    stop = claimed.length > 0 ? stopBehindRunEnd(sessionKey, event) : undefined;
  } catch (err) {
    deps.logger.warn(`silent-exit-reminder: claim lookup failed for ${sessionKey}: ${(err as Error)?.message ?? err}`);
    return;
  }

  if (claimed.length === 0) {
    // Worker closed its task properly. Clear any stale reminder mark so
    // a future silent exit on a reused sessionKey can be reminded again.
    REMINDED.delete(sessionKey);
    return;
  }

  // Skip a worker that was told to stop: the reminder says "continue, then
  // close the task", the opposite of every stop. `worker_cancel` marks the
  // ledger row cancelled and leaves the task claimed, and task_complete and
  // task_fail both refuse a cancelled worker, so the reminder would also ask
  // for a call that cannot succeed. The stop used to count as the operator's
  // own message, and the engagement skip above hid this case by accident.
  if (stop) {
    deps.logger.info(`silent-exit-reminder: skipping ${sessionKey} -- worker is stopped (${stop})`);
    return;
  }

  // Idempotency for double-evaluation: both plugin-eval contexts will
  // fire this handler; whichever wins the race below blocks the other.
  const prev = REMINDED.get(sessionKey);
  if (prev && Date.now() - prev.remindedAt < REMINDED_TTL_MS) {
    deps.logger.info(
      `silent-exit-reminder: session ${sessionKey} silently exited again after reminder (task ${prev.taskId}); leaving for coordinator`,
    );
    return;
  }

  // Workers usually claim one task at a time. If there are multiple,
  // remind about the first; subsequent silent exits will surface the
  // others through the same path on later run-ends.
  const task = claimed[0];
  REMINDED.set(sessionKey, { remindedAt: Date.now(), taskId: task.id });

  // Mark BEFORE the run-end announce check runs (which happens
  // synchronously after this hook returns). The check consumes the
  // marker and suppresses the false "task completed" announce that
  // would otherwise carry the worker's last progress text as the
  // "result". Same shape as tools_load's auto-bump suppression.
  markAutoBumpPending(sessionKey);

  const payload = JSON.stringify({ taskId: task.id, jobId: task.jobId });
  const message = `${REMINDER_MARKER} ${payload}

Your session ended without calling task_complete or task_fail. Task ${task.id} ("${task.title}") in job ${task.jobId} is still claimed and the coordinator is waiting.

Continue any remaining work, then close the task with exactly one of:
- task_complete(taskId: "${task.id}", jobId: "${task.jobId}", result: "<summary + links>")
- task_fail(taskId: "${task.id}", jobId: "${task.jobId}", reason: "<specific blocker>")

Do NOT silently end again -- the coordinator will retry the task on the next exit, wasting minutes of LLM time. If you genuinely cannot complete, call task_fail with a clear reason.`;

  const channel = extractGatewayChannelFromSessionKey(sessionKey);

  // Schedule via setImmediate so the deliver doesn't race with the
  // current run-end's own cleanup. Matches scheduleAutoBump's shape.
  setImmediate(() => {
    deps
      .subagentRun({
        sessionKey,
        message,
        deliver: !!channel,
        idempotencyKey: randomUUID(),
        ...(channel ? { channel } : {}),
        // The runtime's reminder, never a person's message: undeclared, it
        // marked the worker's chat as one a person had written in.
        // It carries the more outside of the origin of the run that exited
        // and the worker's own, the work it continues.
        inputProvenance: runtimeNoticeInputProvenance(
          "silent_exit_reminder",
          undefined,
          reportOriginFor({ runId: event.runId, sessionKey }),
        ),
      })
      .catch((err) => {
        deps.logger.warn(
          `silent-exit-reminder: deliver failed for ${sessionKey} task=${task.id}: ${(err as Error)?.message ?? err}`,
        );
        // Release the marker so a now-stuck task doesn't block real
        // announces until the TTL expires.
        clearAutoBumpPending(sessionKey);
        // Also release the reminder mark so the coordinator can decide
        // whether to retry without our state interfering.
        REMINDED.delete(sessionKey);
      });
  });

  deps.logger.info(
    `silent-exit-reminder: nudged session ${sessionKey} for task ${task.id} ("${task.title}") in job ${task.jobId}`,
  );
}

/**
 * Install the subagent_ended hook. Idempotent: the runtime evaluates
 * the plugin export twice (hooks context + runtime context); the
 * REMINDED Map on globalThis dedupes effects per (sessionKey, task)
 * pair across whichever invocation fires first.
 */
export function installSilentExitReminderHook(api: PlayerOnePluginApi): void {
  api.on("subagent_ended", (event: any) => {
    const deps: ReminderDeps = {
      subagentRun: (params) => api.runtime.subagent.run(params),
      logger: {
        info: (msg) => api.logger.info(msg),
        warn: (msg) => api.logger.warn(msg),
      },
    };
    // Fire and forget. The hook contract allows void return; any error
    // is logged inside the handler.
    void handleSubagentEnded(event, deps);
  });
}
