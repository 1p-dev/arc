/**
 * The fence for an app held in a pretend project (D-1127): a check can press every button there and never touch the
 * real arc's records or the operator's Now. The rules, for a call whose project is one the config names as pretend
 * (`arc-live/pretend.ts`), on top of the project fence every app is under (`project-fence.ts`):
 *
 * - It names no other project (judged by `appProjectScope`, which asks `lookup.isPretendProject` before it lets an
 *   installation's own app switch project by naming one).
 * - A project-scoped method stays on the filter its declaration gives it (the chat must be filed in the project, a
 *   read is pinned to it): nothing more is asked here.
 * - An answer to the operator's inbox (`APP_ANSWER_METHODS`: answer, "Explain more", cancel and the action lease) goes
 *   ahead only for a question whose stored asking chat is filed in the project. The chat is read from the request
 *   itself, never from what the app sent, and a request that is not there, or has no chat (a flow's, a job's, a
 *   notice), cannot be placed and is refused: the fence fails closed.
 * - Any other method is refused. This installation's apps reach every instance-wide method as the operator does
 *   (config, exec, the journal's append, moving an arc...), and none of those is a thing a pretend arc may do. The
 *   Live arc app calls only project-scoped methods and the answers (pinned by `arc-live-app-methods.test.ts`), so
 *   nothing it needs is refused.
 *
 * Pure: the stores come in as the call's own functions, so this file stays a leaf.
 */

import { projectScopeOf } from "../../gateway/method-project-scope.js";
import { APP_ANSWER_METHODS } from "./method-fence.js";

export type PretendFenceCall = {
  method: string;
  sent: Record<string, unknown>;
  /** Is this session filed in the call's project, as the store reads it (`appSessionInProject`). */
  sessionInProject: (sessionKey: string) => boolean;
  /**
   * The chat(s) an operator request touches (asking chat and, when set, `replyTo`),
   * read from the stored request; none when it has no asking chat or is not there.
   */
  sessionOfRequest: ((requestId: string) => string | readonly string[] | null | undefined) | undefined;
};

/** Why the call is refused, in words that follow "an app reaches its own project only:", or null when it may go on. */
export function pretendRefusal(call: PretendFenceCall): string | null {
  if (projectScopeOf(call.method)?.scope === "project") {
    return null;
  }
  if (!APP_ANSWER_METHODS.has(call.method)) {
    return `${call.method} is not one an app in a pretend project may call`;
  }
  // Only `operator.markNoticesRead` reads `requestIds`; every other answer
  // method reads `requestId` only. Checking `requestIds` for other methods
  // would let a pretend app smuggle a real `requestId` (or `token`) past the
  // fence alongside a pretend `requestIds` array. On `markNoticesRead`, check
  // both fields if both are sent so nothing real slips through beside a list.
  let rawIds: unknown[];
  if (call.method === "operator.markNoticesRead") {
    const fromArray = Array.isArray(call.sent.requestIds) ? call.sent.requestIds : [];
    const fromSingle = call.sent.requestId !== undefined ? [call.sent.requestId] : [];
    rawIds = [...fromArray, ...fromSingle];
  } else {
    rawIds = typeof call.sent.requestId === "string" ? [call.sent.requestId] : [];
  }
  const requestIds = rawIds.map((id) => (typeof id === "string" ? id.trim() : ""));
  if (requestIds.length === 0 || requestIds.some((id) => !id) || !call.sessionOfRequest) {
    return `${call.method} names the question it acts on (requestId), and the fence must be able to place it`;
  }
  for (const requestId of requestIds) {
    const placed = call.sessionOfRequest(requestId);
    const sessions = Array.isArray(placed) ? placed : placed ? [placed] : [];
    if (sessions.length === 0) {
      return "the question has no chat the fence can place in the project";
    }
    for (const key of sessions) {
      if (typeof key !== "string" || !key.trim()) {
        return "the question has a target chat the fence cannot place in the project";
      }
      if (!call.sessionInProject(key)) {
        return "the question reaches a chat of another project";
      }
    }
  }
  return null;
}
