/**
 * The timers a sandboxed agent's chats still hold from before the operator took
 * `timer` off the jail (ruling, 2026-10-20), named so the cron service drops
 * them when it starts (`dropOnStart` in `cron/service/state.ts`, wired in
 * `gateway/server-cron.ts`), before its missed-job catch-up can run one.
 *
 * WHICH JOBS. A timer is a cron job with a `sessionInput` payload: the timer
 * tool makes exactly that (`agents/tools/timer-tool.ts`), and the cron service
 * delivers every such run as `source: "timer"`. One is a jailed agent's when
 * the job's agent, or the agent of the chat it wakes, is jailed. A scheduled
 * task the operator made for a jailed agent is an `agentTurn` job and is kept.
 *
 * WHY DROP THEM RATHER THAN LET THEM RUN OUT. Each was set during a turn a
 * member of the public drove. Its `system_message` is text that turn wrote, and
 * it comes back into the visitor's chat as a system entry, with more weight
 * than the visitor's own words had, at a time the visitor chose: the tool had
 * no limit on how far ahead and allowed ten repeats. Each run is a paid turn.
 * With the tool gone the agent cannot list or cancel them either, so nobody
 * inside the chat could stop one. Nothing is lost that the ruling meant to
 * keep: the agent no longer has timers at all.
 */
import type { CronJob } from "../../cron/types.js";
import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { readAgentJailStatus } from "../policy/local-resource-principal.js";

/** The reason the cron service logs for each timer it drops. */
export const JAILED_AGENT_TIMER_DROP_REASON = "timer of a sandboxed agent (operator ruling, 2026-10-20)";

const SESSION_TARGET_PREFIX = "session:";

/** The agents a job belongs to: its own, and the one whose chat it wakes. */
function jobAgentIds(job: Pick<CronJob, "agentId" | "sessionKey" | "sessionTarget">): string[] {
  const ids: string[] = [];
  if (typeof job.agentId === "string" && job.agentId.trim()) {
    ids.push(normalizeAgentId(job.agentId));
  }
  const sessionKey =
    job.sessionKey?.trim() ||
    (typeof job.sessionTarget === "string" && job.sessionTarget.startsWith(SESSION_TARGET_PREFIX)
      ? job.sessionTarget.slice(SESSION_TARGET_PREFIX.length).trim()
      : "");
  if (sessionKey) {
    ids.push(resolveAgentIdFromSessionKey(sessionKey));
  }
  return ids;
}

/**
 * The registration says jailed, positively. Not `isAgentJailed`, which answers
 * yes when the registry cannot be read: this drop destroys the job, and a boot
 * whose config cannot be parsed must not take every agent's timers with it.
 */
function registeredAsJailed(agentId: string): boolean {
  return readAgentJailStatus(agentId) === "jailed";
}

/**
 * Why the cron service should drop this job when it starts, or undefined to
 * keep it. `isJailed` is the principal check; a test passes its own.
 */
export function jailedAgentTimerDropReason(
  job: Pick<CronJob, "agentId" | "sessionKey" | "sessionTarget" | "payload">,
  isJailed: (agentId: string) => boolean = registeredAsJailed,
): string | undefined {
  if (job.payload?.kind !== "sessionInput") {
    return undefined;
  }
  return jobAgentIds(job).some((agentId) => isJailed(agentId)) ? JAILED_AGENT_TIMER_DROP_REASON : undefined;
}
