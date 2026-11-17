import { loadConfig } from "../config/config.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { readHarnessKeyRefs, type HarnessKeyRef } from "../vault/harness-key-refs.js";

/**
 * Where the keys a harness session was started with are kept: on the session's
 * own row (`config/sessions/types.ts`, `harnessKeys`), so each turn reads them
 * with a point lookup and a restart keeps them. Ids and variable names only.
 */

function storePathOf(sessionKey: string): string {
  return resolveStorePath(loadConfig().session?.store, { agentId: parseAgentSessionKey(sessionKey)?.agentId });
}

/** Give a new harness session its keys. False when the store has no row for it. */
export async function writeHarnessKeys(params: { sessionKey: string; keys: HarnessKeyRef[] }): Promise<boolean> {
  const written = await SessionStore.update(storePathOf(params.sessionKey), params.sessionKey, async () => ({
    harnessKeys: params.keys,
  }));
  return written !== null;
}

/** The keys a harness session was started with; none when it was started without. */
export function readHarnessKeys(sessionKey: string): HarnessKeyRef[] {
  return readHarnessKeyRefs(loadSessionEntry(sessionKey).entry?.harnessKeys);
}
