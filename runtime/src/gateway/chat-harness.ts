/**
 * The coding harness a chat runs on, for the reads behind the chat list (`sidebar.chats.list`, `session_index.list` and
 * `session_index.get`). A chat can run on another harness than its agent's settings name, so the list can't work it out
 * from the agent. Read from the chat's own record, never from its agent, and left out where the record names none.
 *
 * Cost per page: one catalogue query for which of its chats are on a harness, then `loadSessionEntriesForKeys` for
 * those alone, which is one batched read per agent they belong to. A page with none reads no session record, and no
 * transcript is read.
 */

import { type HarnessId, harnessIdOf } from "../canon/harnesses/index.js";
import { sessionIndexHarnessChatKeys } from "../chat-catalog/session-index.js";
import { loadConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { readSessionTarget } from "../sessions/session-target.js";
import { loadSessionEntriesForKeys } from "./session-utils.js";

/**
 * The harness a chat's record names: its stored target's, else, for a chat from before targets were stored, the one its
 * session was opened with. Undefined for a chat on Arc itself and for a target that can't be read.
 */
export function harnessOfChat(sessionKey: string, entry: SessionEntry | undefined): HarnessId | undefined {
  const read = readSessionTarget({ sessionKey, entry });
  if (read.status === "absent") {
    return harnessIdOf(entry?.acp?.agent);
  }
  return read.status === "valid" && read.target.kind === "harness" ? read.target.harness : undefined;
}

/** The session records of the harness chats among these keys, and of no other chat. */
export function loadHarnessChatEntries(keys: readonly string[]): Record<string, SessionEntry> {
  const harnessKeys = sessionIndexHarnessChatKeys(keys);
  return harnessKeys.length > 0 ? loadSessionEntriesForKeys(harnessKeys, loadConfig()) : {};
}

/** A list row with its chat's `harness`, or as it was where the records name none. */
export function withChatHarness<Row extends object>(
  row: Row,
  sessionKey: string,
  entries: Record<string, SessionEntry>,
): Row & { harness?: HarnessId } {
  const harness = harnessOfChat(sessionKey, entries[sessionKey]);
  return harness ? { ...row, harness } : row;
}
