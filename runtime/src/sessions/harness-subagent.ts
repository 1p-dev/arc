/**
 * A coding harness's own subagent as an Arc session (`gateway/harness-subagent-session.ts` makes and fills it): its
 * key, and the refusal every send path gives it, since only the harness chat that started it runs it (Frank, 21 Nov:
 * a subagent's session has no chat input).
 */

import crypto from "node:crypto";
import { harnessDefinitionOf } from "../canon/harnesses/index.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { parseAgentSessionKey } from "../routing/session-key.js";

/**
 * The Arc session of a harness chat's subagent: under the chat's own agent, a helper key (`subagent:`, which is
 * what may be spawned by another session), named by the parent and the adapter's child id together so the same child
 * is the same session whenever it is seen, and nothing in the key is the adapter's raw id.
 */
export function harnessSubagentSessionKey(parentSessionKey: string, childSessionId: string): string | undefined {
  const agentId = parseAgentSessionKey(parentSessionKey)?.agentId;
  if (!agentId) {
    return undefined;
  }
  const hash = crypto.createHash("sha256").update(`${parentSessionKey}\0${childSessionId}`).digest("hex").slice(0, 24);
  return `agent:${agentId}:subagent:harness-${hash}`;
}

/** The refusal of a turn sent to a harness's subagent session, or none for any other session. */
export function harnessSubagentSendRefusal(
  entry: Pick<SessionEntry, "harnessSubagent"> | undefined,
): string | undefined {
  const subagent = entry?.harnessSubagent;
  if (!subagent) {
    return undefined;
  }
  const name = harnessDefinitionOf(subagent.harness)?.displayName ?? subagent.harness;
  return `${name} doesn't let you chat with its subagents directly. To change what this one is doing, message the main chat (${subagent.parentSessionKey}).`;
}
