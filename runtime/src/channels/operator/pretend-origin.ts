/**
 * Whether an operator request was raised by a chat filed in a pretend project (D-1127). Such a request stays inside
 * that project: it reaches no channel of the operator's (`askOperator` stores it for the app only) and is left out of
 * every list that is the operator's own (Alerts, the bell, Activity, a harness's decisions), and the pretend arc's Now
 * shows only these (`arc.needs`). So a test that asks, answers or cancels in a pretend project never touches the
 * operator's Now.
 *
 * Wired at setup (`setup.ts`), so the registry stays free of the config and project stores. A request that came from
 * no chat (a flow, a job, a schedule, a webhook, a harness) is no project's and is never pretend.
 *
 * The operator's own lists and asks must keep working: a check that cannot read the config counts a request as not
 * pretend and says so once in the log, never throws. (A malformed `arc` section is already dropped at boot, so this
 * only happens when the whole config cannot be read, and then nothing else works either.)
 */

import { pretendProjectIdsOf } from "../../arc-live/pretend.js";
import { loadConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getSessionProjectId } from "../../projects/store.js";
import type { OperatorRequestSource } from "./registry.js";

const log = createSubsystemLogger("operator-pretend");

/** What the check reads: the live config and the project a chat is filed in. Passed in, so a test needs no mock of either store. */
export type PretendOriginDeps = {
  config: () => Parameters<typeof pretendProjectIdsOf>[0];
  projectOfChat: (sessionKey: string) => string;
  /** Said once when the check could not run, and again only after it has run again. */
  warn?: () => void;
};

const STORES: PretendOriginDeps = {
  config: () => loadConfig(),
  projectOfChat: getSessionProjectId,
  warn: () =>
    log.warn("operator-pretend: the config could not be read, so requests are counted as not pretend until it can be", {
      evt: "operator-pretend-unread",
    }),
};

/** Whether the last check failed, so one outage is one log line. Per process, not per request. */
let failing = false;

/** Runs a read of the config or the project store; false when it throws, with one warning per outage. */
function safely(deps: PretendOriginDeps, run: () => boolean): boolean {
  try {
    const answer = run();
    failing = false;
    return answer;
  } catch {
    if (!failing) {
      failing = true;
      deps.warn?.();
    }
    return false;
  }
}

/** Does the config name any pretend project. Cheap: a read of the live config and no store. False when it cannot be read. */
export function anyPretendProject(deps: PretendOriginDeps = STORES): boolean {
  return safely(deps, () => pretendProjectIdsOf(deps.config()).size > 0);
}

/** Was the request raised by a chat of a pretend project. False for a request from no chat, and when the config cannot be read. */
export function pretendOriginOf(source: OperatorRequestSource, deps: PretendOriginDeps = STORES): boolean {
  if (source.kind !== "agent") {
    return false;
  }
  const chat = source.sessionKey?.trim();
  if (!chat) {
    return false;
  }
  return safely(deps, () => {
    const pretend = pretendProjectIdsOf(deps.config());
    return pretend.size > 0 && pretend.has(deps.projectOfChat(chat));
  });
}
