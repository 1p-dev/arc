/**
 * Who makes a scheduled job, and where it may run: the decisions about the
 * runtime's maker stamp (`makerSessionKey`, which cron stores:
 * `cron/types-shared.ts`, `cron/service/jobs.ts`) and about the chats a job
 * may name. Moved here from cron by the review of lane G (d367ebbc29, N1), so
 * the rule `scheduled.ts` asks and the rules that keep its stamp honest are
 * one folder's. Asked by `cron.add` and `cron.update`
 * (`gateway/server-methods/cron.ts`) and by the `cron` tool before it calls
 * them (`agents/tools/cron-tool.ts`). Pure.
 *
 * THE STAMP ON AN EDIT (`makerStampAfterEdit`): the operator's own edit keeps
 * it (who wrote the words is `writtenBy`'s to say). Anyone else's edit that
 * reshapes the job (its payload, target, `sessionKey` or agent:
 * `patchReshapesJob`) makes the editing session its maker, when the runtime's
 * own tool names that session, and clears the stamp otherwise. An edit that
 * reshapes nothing keeps it: a worker may re-enable a job, reschedule it or
 * run it now, deciding when a job another session made fires, while its words
 * and its maker stay that session's (the review's N4, accepted).
 *
 * WHERE A JOB MAY RUN (`jobTargetRefusal`): anyone but the operator's own
 * connection binds a job only to their own chat. A `session:<key>` target runs
 * the job in that chat under its key (`gateway/server-cron.ts`), and a timer
 * (`sessionInput`) job's callback goes to its `sessionKey`, so every one of
 * those it names must be the session making it, on add and on any edit that
 * reshapes it (the review's H1 for timers, N1 for every bound job). A job
 * that runs in a session of its own (`isolated`) or wakes its agent's main
 * session (`main`) names no other chat to run in; what its run sends a
 * coding harness is still judged by its maker, through the job it carries
 * (`sessions/turn-scheduled-jobs.ts`).
 */

import type { CronJob, CronJobPatch } from "../../cron/types.js";

/** Pure. Whether a patch changes what the job does or where it does it, so whoever made the change shaped it. */
export function patchReshapesJob(patch: CronJobPatch): boolean {
  return (
    patch.payload !== undefined || patch.sessionTarget !== undefined || "sessionKey" in patch || "agentId" in patch
  );
}

/** Pure. What an edit does to the maker stamp (above): set it to the editing session, clear it, or keep it. */
export function makerStampAfterEdit(params: {
  operatorCaller: boolean;
  editorSessionKey: string | undefined;
  patch: CronJobPatch;
}): { set: string } | "clear" | "keep" {
  if (params.operatorCaller || !patchReshapesJob(params.patch)) {
    return "keep";
  }
  const editor = params.editorSessionKey?.trim();
  return editor ? { set: editor } : "clear";
}

/**
 * The chats a job names to run or deliver in: its `session:` target, and a
 * timer's `sessionKey`, which its callback goes to (`cron/service/timer.ts`).
 */
function boundChatsOf(job: Pick<CronJob, "payload" | "sessionKey" | "sessionTarget">): string[] {
  const target = job.sessionTarget.startsWith("session:") ? job.sessionTarget.slice("session:".length) : "";
  const timerChat = job.payload.kind === "sessionInput" ? (job.sessionKey ?? "") : "";
  return [target, timerChat].map((key) => key.trim()).filter(Boolean);
}

const TIMER_REFUSAL =
  "A timer's callback goes only into the chat that sets it: aim a sessionInput job at your own session (session:<your session key>), or send another chat a message instead. Nothing was changed.";
const BOUND_REFUSAL =
  "A scheduled job runs in another chat only when the operator binds it there: bind it to your own session (session:<your session key>) or make it isolated, and send another chat a message instead. Nothing was changed.";

/**
 * Pure. Why a job may not be made or left bound where it is, or undefined
 * when it may: every chat it names (above) is the session making it, unless
 * the operator's own connection made the change.
 */
export function jobTargetRefusal(params: {
  job: Pick<CronJob, "payload" | "sessionKey" | "sessionTarget">;
  operatorCaller: boolean;
  makerSessionKey: string | undefined;
}): string | undefined {
  const chats = boundChatsOf(params.job);
  if (params.operatorCaller || chats.length === 0) {
    return undefined;
  }
  const maker = params.makerSessionKey?.trim().toLowerCase();
  if (maker && chats.every((chat) => chat.toLowerCase() === maker)) {
    return undefined;
  }
  return params.job.payload.kind === "sessionInput" ? TIMER_REFUSAL : BOUND_REFUSAL;
}
