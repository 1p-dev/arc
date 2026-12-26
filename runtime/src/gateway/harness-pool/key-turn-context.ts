/**
 * What a request on Arc's endpoint is for the accounts its key may be handed (T-1206, T-1207), read from what the
 * endpoint knows of its key: moved unchanged out of `harness-pool/pool.ts` so the protocol proxy and the operator-key MCP
 * door read it the same way.
 */

import { readHarnessTurnOrigin } from "../../acp/control-plane/harness-turn-origin.js";
import { withTurnPool } from "../../agents/turn-use-context-of-run.js";
import { hasOwnerApiKeyScope } from "../../canon/api-key-scopes.js";
import { readSessionOrigin } from "../../sessions/session-origin.js";
import { type TurnUseContext, UNKNOWN_TURN_USE_CONTEXT } from "../../sessions/turn-use-context.js";
import { resolveLiveApiKeyById } from "../api-keys-store.js";
import type { HarnessCaller } from "./caller.js";

/** A request read as inside and attended: the operator's own key, or a session Arc started for an inside turn. */
export const INSIDE_TURN_USE_CONTEXT: TurnUseContext = Object.freeze({ unattended: false, outside: false });

/**
 * What a request on Arc's endpoint with no turn held is for the accounts it may use, from what the endpoint knows of
 * its key (T-1206, T-1208; Plan Owner, 6 Dec 19:12): a harness session's key Arc minted (`resolveHarnessCaller`) is
 * the session that holds it, inside only when the session's row records the operator's origin (`readSessionOrigin`; a
 * row with none is outside, as `originOfSessionRow` reads it); a live key carrying the owner switch (`mcp.owner` on a
 * harness key, or `completions.owner` on a plain model key) is the operator's own, inside; any other key, or one whose
 * records do not read, is from outside (`UNKNOWN_TURN_USE_CONTEXT`). Never unattended: that takes a positive fact.
 */
export function unheldKeyTurnContext(keyId: string, caller?: HarnessCaller): TurnUseContext {
  try {
    if (caller) {
      const origin = readSessionOrigin(caller.sessionKey);
      // The seat's own session pays from its own pool, as its chat does.
      return withTurnPool(
        origin === "operator" ? INSIDE_TURN_USE_CONTEXT : UNKNOWN_TURN_USE_CONTEXT,
        caller.sessionKey,
      );
    }
    const key = resolveLiveApiKeyById(keyId);
    return key !== null && hasOwnerApiKeyScope(key.scopes) ? INSIDE_TURN_USE_CONTEXT : UNKNOWN_TURN_USE_CONTEXT;
  } catch {
    return UNKNOWN_TURN_USE_CONTEXT;
  }
}

/**
 * The turn a harness session's call is for, read from the session Arc knows, never from the call (T-1207): the turn it
 * holds now (`readHarnessTurnOrigin`), else its row's origin as `unheldKeyTurnContext` reads it for a caller (inside
 * only when the row records the operator's origin; anything else, or a row that does not read, is outside). For a
 * session key the caller cannot choose: the MCP door's actor, a seat key's own session.
 */
export function sessionTurnUseContext(sessionKey: string): TurnUseContext {
  try {
    const held = readHarnessTurnOrigin(sessionKey)?.useContext;
    if (held) {
      return held;
    }
    return withTurnPool(
      readSessionOrigin(sessionKey) === "operator" ? INSIDE_TURN_USE_CONTEXT : UNKNOWN_TURN_USE_CONTEXT,
      sessionKey,
    );
  } catch {
    return UNKNOWN_TURN_USE_CONTEXT;
  }
}

/**
 * Whether a harness session's turn is from outside (`sessionTurnUseContext`), for a caller that only chooses what to
 * say. It answers yes or no and hands out no turn, so no key can be taken with it.
 */
export function isSessionTurnOutside(sessionKey: string): boolean {
  return sessionTurnUseContext(sessionKey).outside;
}

/**
 * The turn a request on Arc's endpoint is for, for the accounts its key may be handed (T-1207): the harness session's
 * held turn, else what its key is (`unheldKeyTurnContext`); a request with no key is from outside.
 */
export function proxyRequestTurnUseContext(apiKeyId: string | undefined, caller?: HarnessCaller): TurnUseContext {
  if (caller) {
    return sessionTurnUseContext(caller.sessionKey);
  }
  const keyId = apiKeyId?.trim();
  return keyId ? unheldKeyTurnContext(keyId) : UNKNOWN_TURN_USE_CONTEXT;
}
