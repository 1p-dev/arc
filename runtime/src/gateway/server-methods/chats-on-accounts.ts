import { retargetSessionEntry } from "../../agents/providers/retarget/session-entry.js";
import { loadConfig } from "../../config/config.js";
import { forEachSessionEntry } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
import { resolveLineageBackfillStorePaths } from "../../sessions/session-lineage-backfill.js";
import { ROUTER_REPLACE_CHATS_NAMED, type RouterReplaceChats } from "./router-replace-chats.js";

const log = createSubsystemLogger("gateway/providers");

type ChatRow = { sessionKey: string; entry: SessionEntry };

function forEachStoredChat(visit: (row: ChatRow) => void): void {
  for (const storePath of resolveLineageBackfillStorePaths(loadConfig())) {
    forEachSessionEntry(storePath, (row) => visit(row));
  }
}

/**
 * The chats somebody set to one of `accounts`, by the rule the account-removal check uses: the owner's account pick
 * and a model picked with `@account` count; an account Arc placed by itself and a helper that has ended don't. A
 * scheduled job counts once, by its own row: the saved copy of each of its runs is a record, not a chat.
 */
export function chatsSetToAccounts(
  accounts: readonly string[],
  forEachChat: (visit: (row: ChatRow) => void) => void = forEachStoredChat,
): RouterReplaceChats {
  const chats: RouterReplaceChats = { total: 0, helpers: 0, named: [] };
  if (accounts.length === 0) {
    return chats;
  }
  const ids = { from: "", to: "", targetProfiles: [], accounts: new Set(accounts), accountsOnly: true as const };
  try {
    forEachChat(({ sessionKey, entry }) => {
      if (isCronRunSessionKey(sessionKey) || !retargetSessionEntry(ids, entry, sessionKey)) {
        return;
      }
      chats.total += 1;
      if (entry.spawnedBy?.trim()) {
        chats.helpers += 1;
      } else if (chats.named.length < ROUTER_REPLACE_CHATS_NAMED) {
        // A scheduled job's row has a label and no title.
        const title = entry.title?.trim() || entry.label?.trim();
        chats.named.push({ sessionKey, ...(title ? { title } : {}) });
      }
    });
  } catch (err) {
    // The confirm still goes out: it says that the count may be short.
    log.warn(`evt=router_replace_chats_unread error=${err instanceof Error ? err.message : String(err)}`);
    chats.incomplete = true;
  }
  return chats;
}
