/**
 * Whether an operator request was raised by a chat filed in a pretend project (D-1127). Such a request stays inside
 * that project: it reaches no channel of the operator's (`askOperator` stores it for the app only) and is left out of
 * every list that is the operator's own (Alerts, the bell, Activity, a harness's decisions), and the pretend arc's Now
 * shows only these (`arc.needs`). So a test that asks, answers or cancels in a pretend project never touches the
 * operator's Now.
 *
 * Wired at setup (`setup.ts`), so the registry stays free of the config and project stores. A request that came from
 * no chat (a flow, a job, a schedule, a webhook, a harness) is no project's and is never pretend.
 */

import { pretendProjectIdsOf } from "../../arc-live/pretend.js";
import { loadConfig } from "../../config/config.js";
import { getSessionProjectId } from "../../projects/store.js";
import type { OperatorRequestSource } from "./registry.js";

/** What the check reads: the live config and the project a chat is filed in. Passed in, so a test needs no mock of either store. */
export type PretendOriginDeps = {
  config: () => Parameters<typeof pretendProjectIdsOf>[0];
  projectOfChat: (sessionKey: string) => string;
};

const STORES: PretendOriginDeps = { config: () => loadConfig(), projectOfChat: getSessionProjectId };

/** Was the request raised by a chat of a pretend project. Throws when the config cannot be read: the caller fails closed. */
export function pretendOriginOf(source: OperatorRequestSource, deps: PretendOriginDeps = STORES): boolean {
  if (source.kind !== "agent") {
    return false;
  }
  const chat = source.sessionKey?.trim();
  if (!chat) {
    return false;
  }
  const pretend = pretendProjectIdsOf(deps.config());
  return pretend.size > 0 && pretend.has(deps.projectOfChat(chat));
}
