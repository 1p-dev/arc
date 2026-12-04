import { loadConfig } from "../config/config.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { parseAgentSessionKey } from "../routing/session-key.js";

function storePathOf(sessionKey: string): string {
  return resolveStorePath(loadConfig().session?.store, { agentId: parseAgentSessionKey(sessionKey)?.agentId });
}

/** Write `pairedWith` onto a newly created session's row under the store lock. False if no row exists. */
export async function writePairedWith(params: {
  sessionKey: string;
  partnerSessionKey: string;
  pairedBy: string;
}): Promise<boolean> {
  const partnerSessionKey = params.partnerSessionKey.trim();
  const pairedBy = params.pairedBy.trim();
  if (!partnerSessionKey || !pairedBy) {
    return false;
  }
  const written = await SessionStore.update(storePathOf(params.sessionKey), params.sessionKey, async () => ({
    pairedWith: { sessionKey: partnerSessionKey, pairedBy },
  }));
  return written !== null;
}
