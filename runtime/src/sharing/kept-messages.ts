/**
 * A member's words from the moment this side takes them until they are in the chat.
 *
 * The member hears that its words arrived while their write may still wait behind the chat's running turn, in memory.
 * So they are kept in `share_messages_kept` first, and go from there once a turn has read them or the transcript holds
 * them. What a process left behind is written at the next start, once: the transcript is asked for the message's key.
 *
 * Only for a live share and a member still on its roster. Words left when a member goes or the share ends are deleted
 * then (`files/install.ts`), and asked about again at the start, since the process may have ended in between.
 *
 * A share's own line (joined, left, ended) is kept the same way, in the same table, as the entry it is (`entry_json`).
 * What is left of those at the start is written too, but once the share is over only the lines that say so.
 */

import { db, type Row } from "../a2a/store/rows.js";
import {
  deliverPassiveSystemEntry,
  type PassiveEntryResult,
  refuseSteer,
} from "../agents/session-input/passive-entry.js";
import { deliverPassiveRemoteInput, type KeptRemoteInput } from "../agents/session-input/passive-remote-input.js";
import type { AppendSystemEntryParams } from "../gateway/system-entry.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runPlayerOneDbWrite } from "../player-one-db/database.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { isShareLive, shareStateAt } from "./decide.js";
import { parseSharePeerId, sharePeerId } from "./paths.js";
import { getShareRosterMember } from "./store-roster.js";
import { getShareByLocalId, listSharesByWireId } from "./store.js";
import type { ShareNoticeEvent, ShareState } from "./types.js";

const log = createSubsystemLogger("sharing");

/** Words that could not be written for this long (their chat is gone) are given up. */
export const SHARE_KEPT_MESSAGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type ShareMessageToKeep = {
  shareLocalId: string;
  sessionKey: string;
  text: string;
  provenance: InputProvenance;
  idempotencyKey: string;
};

async function dropKept(idempotencyKey: string): Promise<void> {
  await runPlayerOneDbWrite(() =>
    db().prepare("DELETE FROM share_messages_kept WHERE idempotency_key = ?").run(idempotencyKey),
  );
}

/** How one message is kept while it is on its way (`deliverPassiveRemoteInput`). */
export function keepShareMessage(message: ShareMessageToKeep, now: number): KeptRemoteInput {
  return {
    save: async () => {
      await runPlayerOneDbWrite(() =>
        db()
          .prepare(
            `INSERT OR IGNORE INTO share_messages_kept
               (idempotency_key, share_local_id, local_session_key, text, provenance_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            message.idempotencyKey,
            message.shareLocalId,
            message.sessionKey,
            message.text,
            JSON.stringify(message.provenance),
            now,
          ),
      );
    },
    drop: () => dropKept(message.idempotencyKey),
  };
}

/** A share's line as its chat stores it. */
export type ShareLineEntry = AppendSystemEntryParams & { idempotencyKey: string };

/** Drops a kept line once it is in the chat. A failed write leaves it for the next start. */
function dropLineWhenInChat(entry: ShareLineEntry): (result: PassiveEntryResult) => void {
  return (result) => {
    if (result !== "failed") {
      void dropKept(entry.idempotencyKey).catch((error: unknown) =>
        log.warn(`evt=share-line-still-kept session=${entry.sessionKey}: ${String(error)}`),
      );
    }
  };
}

/**
 * Keep a share's line until it is in the chat. Answers what the delivery calls when it knows (`onSettled`). A line that
 * can't be kept is delivered all the same.
 */
export async function keepShareLine(
  shareId: string,
  entry: ShareLineEntry,
): Promise<((result: PassiveEntryResult) => void) | undefined> {
  try {
    const share = listSharesByWireId(shareId)[0];
    if (!share) {
      return undefined;
    }
    await runPlayerOneDbWrite(() =>
      db()
        .prepare(
          `INSERT OR IGNORE INTO share_messages_kept
             (idempotency_key, share_local_id, local_session_key, text, provenance_json, entry_json, created_at)
           VALUES (?, ?, ?, ?, '{}', ?, ?)`,
        )
        .run(
          entry.idempotencyKey,
          share.localId,
          entry.sessionKey,
          entry.text,
          JSON.stringify(entry),
          entry.now ?? Date.now(),
        ),
    );
    return dropLineWhenInChat(entry);
  } catch (error) {
    log.warn(`evt=share-line-not-kept share=${shareId}: ${String(error)}`);
    return undefined;
  }
}

const SHARE_OPEN_STATES: ReadonlySet<ShareState> = new Set<ShareState>(["asked", "active"]);
/** The lines that say a share, or an ask to join one, is over. */
const CLOSING_LINES: ReadonlySet<unknown> = new Set<ShareNoticeEvent>([
  "refused",
  "removed",
  "left",
  "share-ended",
  "share-expired",
]);

/** Appended, never steered: only an append asks the transcript whether it holds the line already. */
async function writeKeptLine(shareLocalId: string, entry: ShareLineEntry, now: number): Promise<void> {
  const share = getShareByLocalId(shareLocalId);
  const open = share !== null && SHARE_OPEN_STATES.has(shareStateAt(share, now));
  if (!open && !CLOSING_LINES.has(entry.data?.event)) {
    await dropKept(entry.idempotencyKey);
    log.info(`evt=share-kept-line-dropped share=${shareLocalId}`);
    return;
  }
  await deliverPassiveSystemEntry(entry, { steer: refuseSteer }, { onSettled: dropLineWhenInChat(entry) });
}

/** A member is off the share: no later start writes words of its that are still kept. */
export async function dropKeptShareMessagesOfMember(share: {
  localId: string;
  shareId: string;
  participantId: string;
}): Promise<void> {
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `DELETE FROM share_messages_kept
          WHERE share_local_id = ? AND json_extract(provenance_json, '$.remoteAuthor.peerId') = ?`,
      )
      .run(share.localId, sharePeerId(share.shareId, share.participantId)),
  );
}

/** A share has ended or expired: no later start writes what is still kept for it. */
export async function dropKeptShareMessagesOfShare(shareLocalId: string): Promise<void> {
  await runPlayerOneDbWrite(() =>
    // Its own lines stay: that it ended is one of them.
    db().prepare("DELETE FROM share_messages_kept WHERE share_local_id = ? AND entry_json IS NULL").run(shareLocalId),
  );
}

/** Whether the share is live now and the words' author is still on its roster. Anything unclear is a no. */
function mayStillWrite(shareLocalId: string, provenance: InputProvenance, now: number): boolean {
  const share = getShareByLocalId(shareLocalId);
  const author = parseSharePeerId(provenance.remoteAuthor?.peerId);
  return Boolean(
    share &&
    author &&
    author.shareId === share.shareId &&
    isShareLive(share, now) &&
    getShareRosterMember(share.localId, author.participantId),
  );
}

/** After a start: write the words and lines the last process did not get into their chats, oldest first. */
export async function writeKeptShareMessages(now = Date.now()): Promise<void> {
  await runPlayerOneDbWrite(() =>
    db()
      .prepare("DELETE FROM share_messages_kept WHERE created_at < ?")
      .run(now - SHARE_KEPT_MESSAGE_MAX_AGE_MS),
  );
  const rows = db().prepare("SELECT * FROM share_messages_kept ORDER BY created_at, rowid").all() as Row[];
  for (const row of rows) {
    const idempotencyKey = String(row.idempotency_key);
    try {
      const entryJson = row.entry_json as string | null;
      if (entryJson !== null) {
        await writeKeptLine(String(row.share_local_id), JSON.parse(entryJson) as ShareLineEntry, now);
        continue;
      }
      const provenance = JSON.parse(String(row.provenance_json)) as InputProvenance;
      if (!mayStillWrite(String(row.share_local_id), provenance, now)) {
        await dropKept(idempotencyKey);
        log.info(`evt=share-kept-message-dropped share=${String(row.share_local_id)}`);
        continue;
      }
      await deliverPassiveRemoteInput({
        sessionKey: String(row.local_session_key),
        text: String(row.text),
        provenance,
        idempotencyKey,
        principal: "share",
        // Appended, never steered: only an append asks the transcript whether it holds the message already.
        mayInject: async () => false,
        kept: { save: async () => {}, drop: () => dropKept(idempotencyKey), keepOnError: true },
      });
    } catch (error) {
      log.warn(`evt=share-kept-message-not-written share=${String(row.share_local_id)}: ${String(error)}`);
    }
  }
}
