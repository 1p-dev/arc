import { resolveStorePath } from "../../config/sessions/paths.js";
import { getStoredSessionRowStrict } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { loadSessionEntry } from "../session-utils.lookup.js";

/**
 * A harness chat's stored row, for deciding which pool pays for it; undefined when it has none yet. Throws when the row
 * is there but cannot be read: the ordinary read answers that as no row, or with an older row under another spelling of
 * the key, and the chat would then be paid from a pool nobody chose for it.
 */
export function readSessionRowForPool(sessionKey: string): SessionEntry | undefined {
  const { cfg, entry, canonicalKey, legacyKey } = loadSessionEntry(sessionKey);
  if (entry && !legacyKey) {
    return entry;
  }
  const storePath = resolveStorePath(cfg.session?.store, { agentId: resolveAgentIdFromSessionKey(canonicalKey) });
  const row = getStoredSessionRowStrict(storePath, canonicalKey);
  if (row.state === "found") {
    return row.entry;
  }
  if (row.state === "missing") {
    return entry;
  }
  throw new Error(`the chat's stored row could not be read (${row.state})`);
}
