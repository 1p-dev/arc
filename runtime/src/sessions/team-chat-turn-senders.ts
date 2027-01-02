import { resolveGlobalMap } from "../shared/global-singleton.js";

/**
 * The chats whose teammate messages a turn has read since it started, by its run id, which a retry or a fallback of the
 * turn keeps. A turn's tools are built with the message that started it, so what a later message asked for is known
 * here alone. Kept in memory for the latest runs, one map for the process however many bundle chunks load this module
 * (a restart ends every turn).
 */
const read = resolveGlobalMap<string, Set<string>>(Symbol.for("player-one.team-chat-turn-senders"));

const RUNS_KEPT = 1_000;

function slot(sessionKey: string): string {
  return sessionKey.trim().toLowerCase();
}

/** The run read a teammate's message sent from `fromSessionKey`. */
export function noteTeamChatTurnSender(runId: string, fromSessionKey: string): void {
  const senders = read.get(runId) ?? new Set<string>();
  senders.add(slot(fromSessionKey));
  read.delete(runId);
  read.set(runId, senders);
  if (read.size > RUNS_KEPT) {
    const [oldest] = read.keys();
    if (oldest !== undefined) {
      read.delete(oldest);
    }
  }
}

/** Whether the run has read a teammate's message from a chat other than `fromSessionKey`. */
export function turnReadAnotherSender(runId: string | undefined, fromSessionKey: string): boolean {
  const own = slot(fromSessionKey);
  return runId !== undefined && [...(read.get(runId) ?? [])].some((sender) => sender !== own);
}

export const __testing = { reset: () => read.clear() };
