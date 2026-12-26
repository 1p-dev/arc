/** Which last resort a harness chat's pool has, for the checks made beside the one that pays (`pool.ts`). */

import { getAgentHarness } from "../../agents/agent-harness/store.js";
import { isHarnessId } from "../../canon/harnesses/index.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { readSessionTarget } from "../../sessions/session-target.js";
import { loadSessionEntry } from "../session-utils.lookup.js";
import { isOrdinaryAgentHarnessSession } from "./caller.js";

/**
 * `poolHarness: "arc"` for an ordinary agent's chat on a harness: with no pool of the chat's, its project's or its
 * agent's, it is on Default Pool and not on the harness's own. A chat with a session is read as the requests it pays
 * for are (`isOrdinaryAgentHarnessSession`); one that is only starting has no target on its row yet, so its agent says.
 *
 * Throws when the row or the agent cannot be read, so that a start is refused rather than checked on another pool.
 */
export function poolHarnessOfSession(sessionKey: string | undefined): { poolHarness?: "arc" } {
  const key = sessionKey?.trim();
  if (!key) {
    return {};
  }
  const entry = loadSessionEntry(key).entry;
  if (entry?.acp || readSessionTarget({ sessionKey: key, entry }).status !== "absent") {
    return isOrdinaryAgentHarnessSession(key, entry) ? { poolHarness: "arc" } : {};
  }
  const agentId = parseAgentSessionKey(key)?.agentId;
  return agentId && !isHarnessId(agentId) && getAgentHarness(agentId) === undefined ? { poolHarness: "arc" } : {};
}
