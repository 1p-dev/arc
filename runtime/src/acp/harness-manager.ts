/**
 * A coding harness's manager: the session that started it, which directs its
 * work (Arc's story: a manager gives a harness a directive, trusts it, and
 * judges it by its result, so the harness trusts its manager the same way).
 *
 * Which session that is comes from the harness's own row, written by the
 * runtime when it spawned the harness (`harnessSessionStarter`), the session
 * `manager_respond` reports to. A message is the manager's only when its
 * sender is that session, read from the delivery's record, or for a message
 * outside team chat (the start's directive) from its provenance, both of which
 * the runtime stamps with the sending session's own key; nothing a sender
 * writes can claim it. A sibling, any other session, or a sender on another instance keeps the
 * teammate tag.
 */

import type { SessionEntry } from "../config/sessions/types.js";
import { cleanHarnessTagLabel, harnessSessionStarter } from "../mcp-server/harness-session/standing.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { resolvePairedPeer } from "../sessions/paired-session.js";
import { buildHarnessManagerModelMarker, type TeamChatRecord } from "../sessions/team-chat.js";
import { readAcpSessionEntry } from "./runtime/session-meta.js";

type ReadEntry = (sessionKey: string) => SessionEntry | undefined;

const readStoredEntry: ReadEntry = (sessionKey) => readAcpSessionEntry({ sessionKey })?.entry;

/** The name a harness knows its manager by: the manager session's label, else its agent's id. */
export function harnessManagerName(managerKey: string, readEntry: ReadEntry = readStoredEntry): string {
  return cleanHarnessTagLabel(readEntry(managerKey)?.label) || resolveAgentIdFromSessionKey(managerKey);
}

/**
 * The harness's manager's name when this delivered team-chat message is from
 * it, else undefined.
 */
export function teamChatFromHarnessManager(params: {
  /** The harness session's own row. */
  entry: SessionEntry | undefined;
  record: TeamChatRecord;
  readEntry?: ReadEntry;
}): string | undefined {
  const { record } = params;
  if (record.direction !== "incoming" || record.remoteAuthor) {
    return undefined;
  }
  return managerNameIfSender(params.entry, record.fromSessionKey, params.readEntry);
}

/**
 * When this delivered team-chat message is from a teammate paired with this
 * harness session by its own current lead (`sessions/paired-session.ts`),
 * returns the peer's and manager's names; else undefined. Checked strictly
 * against stored rows (never message text, never remote authors).
 */
export function teamChatFromPairedPeer(params: {
  /** The harness session's own key. */
  recipientKey: string | undefined;
  /** The harness session's own row. */
  entry: SessionEntry | undefined;
  record: TeamChatRecord;
  readEntry?: ReadEntry;
}): { peerName: string; managerName: string } | undefined {
  const { record } = params;
  const recipientKey = params.recipientKey?.trim() || record.toSessionKey?.trim();
  if (!recipientKey || record.direction !== "incoming" || record.remoteAuthor) {
    return undefined;
  }
  const readEntry = params.readEntry ?? readStoredEntry;
  const senderEntry = readEntry(record.fromSessionKey);
  const pair = resolvePairedPeer({
    senderKey: record.fromSessionKey,
    senderEntry,
    recipientKey,
    recipientEntry: params.entry,
  });
  if (!pair) {
    return undefined;
  }
  return {
    peerName: harnessManagerName(record.fromSessionKey, readEntry),
    managerName: harnessManagerName(pair.pairedBy, readEntry),
  };
}

/**
 * The harness's manager's name when this message, delivered outside team chat
 * (the start's directive, a steer), is from it by its provenance, else
 * undefined. The runtime stamps `sourceSessionKey` with the sending session's
 * own key, and a runtime notice that may not lift a halt (a stop, a reminder)
 * carries none (`sessions/input-provenance.ts`), so it is never tagged.
 */
export function inputFromHarnessManager(params: {
  /** The harness session's own row. */
  entry: SessionEntry | undefined;
  provenance: InputProvenance | undefined;
  readEntry?: ReadEntry;
}): string | undefined {
  const { provenance } = params;
  if (provenance?.kind !== "inter_session" || !provenance.sourceSessionKey) {
    return undefined;
  }
  return managerNameIfSender(params.entry, provenance.sourceSessionKey, params.readEntry);
}

/** The model's copy of a message from the harness's manager outside team chat: the tag, then the words. */
export function buildHarnessManagerInputText(message: string, managerName: string): string {
  return `${buildHarnessManagerModelMarker(managerName)}\n\n${message}`;
}

function managerNameIfSender(
  entry: SessionEntry | undefined,
  senderKey: string,
  readEntry: ReadEntry | undefined,
): string | undefined {
  const manager = harnessSessionStarter(entry);
  if (!manager || manager.toLowerCase() !== senderKey.trim().toLowerCase()) {
    return undefined;
  }
  return harnessManagerName(manager, readEntry);
}
