/**
 * The row a turn picks its account pool from, when the turn is a helper's report in the chat of a phone line's caller.
 *
 * A helper started during a call takes over the pool the operator chose for the line (`starter-pool-row.ts`), and the
 * turn its report starts doesn't come through the phone line, so nothing else names that pool for it. The proof is the
 * helper's own row: a pool inherited from this chat with the operator's mark, which only the gateway writes. A chat with
 * a pool of its own keeps it, and every other turn picks its pool as any chat does.
 */

import { loadConfig } from "../../config/config.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { isVoiceCallExtensionSessionKey } from "../../sessions/session-key-utils.js";
import { starterKeyOf } from "../../sessions/session-lineage.js";
import { resolveDefaultAgentId } from "../agent-scope.js";
import type { SessionRowPoolFields } from "./session-pool-rule.js";

/** The helper's pool as a row, or undefined when the turn is no such report. */
export function reportTurnPoolRow(params: {
  sessionKey: string | undefined;
  row: SessionRowPoolFields | undefined;
  inputProvenance: InputProvenance | undefined;
}): SessionRowPoolFields | undefined {
  const { sessionKey, row, inputProvenance } = params;
  const helperKey = inputProvenance?.kind === "inter_session" ? inputProvenance.sourceSessionKey : undefined;
  if (!sessionKey || !helperKey || row?.poolId?.trim() || !isVoiceCallExtensionSessionKey(sessionKey)) {
    return undefined;
  }
  const helper = readRow(helperKey);
  const starterKey = starterKeyOf(helper);
  if (!helper?.poolId || helper.poolAssignedBy !== "inherited" || helper.poolInheritedFromOperator !== true) {
    return undefined;
  }
  return starterKey && callerPart(starterKey) === callerPart(sessionKey)
    ? { poolId: helper.poolId, poolAssignedBy: "inherited", poolInheritedFromOperator: true }
    : undefined;
}

function readRow(sessionKey: string): SessionEntry | undefined {
  const agentId = parseAgentSessionKey(sessionKey)?.agentId;
  return agentId
    ? (SessionStore.get(resolveStorePath(loadConfig().session?.store, { agentId }), sessionKey) ?? undefined)
    : undefined;
}

/** A call starts helpers under its bare key, the default agent's as the gateway stores it; the report names it in full. */
function callerPart(sessionKey: string): string {
  const parsed = parseAgentSessionKey(sessionKey);
  return parsed
    ? `${parsed.agentId}:${parsed.rest}`
    : `${resolveDefaultAgentId(loadConfig())}:${sessionKey.trim().toLowerCase()}`;
}
