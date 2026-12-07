/**
 * What a request on Arc's endpoint is for the accounts its key may be handed (T-1206, T-1207), read from what the
 * endpoint knows of its key: moved unchanged out of `harness-pool/pool.ts` so the protocol proxy and the operator-key MCP
 * door read it the same way.
 */

import { readHarnessTurnOrigin } from "../../acp/control-plane/harness-turn-origin.js";
import type { McpScope } from "../../canon/api-key-scopes.js";
import { readSessionOrigin } from "../../sessions/session-origin.js";
import { type TurnUseContext, UNKNOWN_TURN_USE_CONTEXT } from "../../sessions/turn-use-context.js";
import { resolveLiveApiKeyById } from "../api-keys-store.js";
import type { HarnessCaller } from "./caller.js";

/** A request read as inside and attended: the operator's own harness, or a session Arc started for an inside turn. */
export const INSIDE_TURN_USE_CONTEXT: TurnUseContext = Object.freeze({ unattended: false, outside: false });

/** The owner switch a key carries for the operator's own harness (`mcp-owner-delegation.ts`). */
const MCP_OWNER_SCOPE: McpScope = "mcp.owner";

/**
 * What a request on Arc's endpoint with no turn held is for the accounts it may use, from what the endpoint knows of
 * its key (T-1206; Plan Owner, 6 Dec 19:12): a harness session's key Arc minted (`resolveHarnessCaller`) is the session
 * that holds it, inside only when the session's row records the operator's origin (`readSessionOrigin`; a row with none
 * is outside, as `originOfSessionRow` reads it); a key carrying the owner switch (`mcp.owner`,
 * `mcp-owner-delegation.ts`) is the operator's own harness, inside; any other key, or one whose records do not read, is
 * from outside (`UNKNOWN_TURN_USE_CONTEXT`). Never unattended: that takes a positive fact.
 */
export function unheldKeyTurnContext(keyId: string, caller?: HarnessCaller): TurnUseContext {
  try {
    if (caller) {
      const origin = readSessionOrigin(caller.sessionKey);
      return origin === "operator" ? INSIDE_TURN_USE_CONTEXT : UNKNOWN_TURN_USE_CONTEXT;
    }
    const key = resolveLiveApiKeyById(keyId);
    return key !== null && (key.scopes as readonly string[]).includes(MCP_OWNER_SCOPE)
      ? INSIDE_TURN_USE_CONTEXT
      : UNKNOWN_TURN_USE_CONTEXT;
  } catch {
    return UNKNOWN_TURN_USE_CONTEXT;
  }
}

/**
 * The turn a request on Arc's endpoint is for, for the accounts its key may be handed (T-1207): the harness session's
 * held turn, else what its key is (`unheldKeyTurnContext`); a request with no key is from outside.
 */
export function proxyRequestTurnUseContext(apiKeyId: string | undefined, caller?: HarnessCaller): TurnUseContext {
  if (caller) {
    return readHarnessTurnOrigin(caller.sessionKey)?.useContext ?? unheldKeyTurnContext(caller.keyId, caller);
  }
  const keyId = apiKeyId?.trim();
  return keyId ? unheldKeyTurnContext(keyId) : UNKNOWN_TURN_USE_CONTEXT;
}

