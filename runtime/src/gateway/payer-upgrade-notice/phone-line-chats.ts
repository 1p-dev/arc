/**
 * The chats a phone line's calls run in, each with the project and the row a helper start reads for it. Reads only.
 *
 * A call runs under the short key (`voice:<number>`), and its project is filed there. Its row can be stored under the
 * full key too (`agent:<default agent>:voice:<number>`), where the chat's settings are saved. A start looks the row up
 * through `resolveGatewaySessionStoreLookup`, and so does this, so both take the same one.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { listSessionKeysMatching, resolveStorePath, SessionStore } from "../../config/sessions.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { DEFAULT_PROJECT_ID, readSessionProjectIdStrict } from "../../projects/pool-read.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import {
  resolveGatewaySessionStoreLookup,
  resolveSessionStoreAgentId,
  resolveSessionStoreKey,
} from "../session-utils.lookup.js";

const PAGE_SIZE = 100;

/** `row` is undefined for a caller with no chat yet. */
export type CallChat = { projectId: string; dialled: boolean; row: SessionEntry | undefined };

/**
 * The short keys of callers' chats, each number once, whichever key its row or its project is stored under. A withheld
 * number's chat (`voice:call:<id>`) is for one call, so an old one decides nothing, and a call from the web page
 * (`agent:<id>:voice:<uuid>`) is on no phone line.
 */
function callerKeys(cfg: PlayerOneConfig): Set<string> {
  const storeOf = (agentId: string) => resolveStorePath(cfg.session?.store, { agentId });
  const fullPrefix = resolveSessionStoreKey({ cfg, sessionKey: "voice:" });
  const lookedUpIn = storeOf(resolveSessionStoreAgentId(cfg, fullPrefix));
  const writtenIn = storeOf(resolveAgentIdFromSessionKey("voice:"));
  const filed = getPlayerOneDb()
    .prepare("SELECT session_key FROM session_projects WHERE session_key LIKE 'voice:%'")
    .all() as Array<{ session_key: string }>;
  const keys = [
    ...listSessionKeysMatching(writtenIn, ["voice:%"]),
    ...listSessionKeysMatching(lookedUpIn, ["voice:%", `${fullPrefix}%`]),
    ...filed.map((row) => row.session_key),
  ].map((key) => (key.startsWith(fullPrefix) ? `voice:${key.slice(fullPrefix.length)}` : key));
  return new Set(keys.filter((key) => /^voice:\d+$/.test(key)));
}

/** The row a start from this chat reads, and whether a stored one couldn't be read, which the lookup doesn't say. */
function readStarterRow(cfg: PlayerOneConfig, key: string): { row: SessionEntry | undefined; unread: boolean } {
  const canonicalKey = resolveSessionStoreKey({ cfg, sessionKey: key });
  const agentId = resolveSessionStoreAgentId(cfg, canonicalKey);
  const storePath = resolveStorePath(cfg.session?.store, { agentId });
  const unread = [canonicalKey, key].some((spelling) => {
    const { state } = SessionStore.getStrict(storePath, spelling);
    return state !== "found" && state !== "missing";
  });
  const { match } = resolveGatewaySessionStoreLookup({ cfg, key, canonicalKey, agentId, pointQuery: true });
  return { row: match?.entry, unread };
}

/** Every chat the line's calls run in now, with one that stands for new callers. */
export async function readCallChats(
  line: { number: string; takesCalls: boolean },
  { cfg, isStopped }: { cfg: PlayerOneConfig; isStopped?: () => boolean },
  unread: Set<string>,
): Promise<CallChat[]> {
  // The conversations the line dials run in the chat of its own number.
  const ownKey = `voice:${line.number.replace(/\D/g, "")}`;
  const chats: CallChat[] = line.takesCalls ? [{ projectId: DEFAULT_PROJECT_ID, dialled: false, row: undefined }] : [];
  const keys = line.takesCalls ? callerKeys(cfg).add(ownKey) : new Set([ownKey]);
  let read = 0;
  for (const key of keys) {
    if (isStopped?.()) {
      break;
    }
    const starter = readStarterRow(cfg, key);
    if (starter.unread) {
      unread.add("Some callers' chats couldn't be read, so the pools their calls' helpers paid from aren't known.");
    }
    chats.push({
      projectId: readSessionProjectIdStrict(key) ?? DEFAULT_PROJECT_ID,
      dialled: key === ownKey,
      row: starter.row,
    });
    read += 1;
    if (read % PAGE_SIZE === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  return chats;
}
