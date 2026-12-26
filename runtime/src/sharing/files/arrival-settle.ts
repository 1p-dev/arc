/**
 * A received set settled (private-repo/1p/plans/shared-documents/ D17; lanes/files-and-
 * wake.md L9, L14, L15, L16; findings 8 and 9).
 *
 * Arrived: the row records where the file landed and waits for a turn; the
 * sync word comes from this side's own hashes; when the sender could not ship
 * a diff and this side holds the bytes it was built on, this side computes it
 * (L14). One silent `share-announcement` is written, steered into a running
 * turn only within the injection budget; while none of them has been seen, at
 * most three are written per sender and document, the fourth arrival writes one
 * summary line and later ones write nothing until a turn has looked (L16).
 * Older incoming folders of that document from that sender that a turn has
 * seen go (L9). Then the wake card and Always decide (`wake.ts`); the first
 * settled join send wakes the joiner once (U8).
 *
 * Failed: the row says so and a silent line says `share fetch` asks again; no
 * wake for a failure. Nothing writes the agent's own copy, ever.
 */

import { decodeA2aTransferPublishedRef } from "../../a2a/files/transfer-storage.js";
import { db, type Row } from "../../a2a/store/rows.js";
import type { PassiveEntryResult } from "../../agents/session-input/passive-entry.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isShareLive } from "../decide.js";
import { SHARE_MEMBER_INPUT } from "../member-input.js";
import { buildSendDetails } from "../send-details.js";
import { getShareSend, updateShareSend, type ShareSendRecord } from "../sends.js";
import { findShareDocumentByName } from "../store-documents.js";
import { getShareRosterMember } from "../store-roster.js";
import type { ShareRecord, ShareRosterMember } from "../store-rows.js";
import { getShareByLocalId } from "../store.js";
import { noteShareChatArrival } from "../wake.js";
import { composeShareAnnouncementEntry, type ShareAnnouncementFacts } from "./announcement-entry.js";
import { shareFilesConsumer } from "./consumer-instance.js";
import { readCopyHash } from "./copy-hash.js";
import { shareFilesDeps } from "./deps.js";
import { resolveShareFilesLanding } from "./destination.js";
import { removeIncomingFolder } from "./incoming-cleanup.js";
import { onShareJoinSendSettled } from "./join-wake.js";
import { isNoteUnderway, notesUnderwayFor, noteSettled, noteUnderway } from "./notes-underway.js";
import { recordShareNoteTurnStart } from "./running-turn.js";
import { readPlaceForDiff } from "./send-copy.js";
import {
  findLandedSendWithHash,
  findReceivedSendWithHash,
  receivedSendBySet,
  supersededIncoming,
  unseenEntriesFor,
  unwrittenArrivals,
} from "./sends-queries.js";
import { decideShareSync, type ShareSyncWord } from "./sync-check.js";
import { shareForPurpose } from "./transfer-authority.js";

const log = createSubsystemLogger("sharing/files");

/** While none is seen, at most this many entries per sender and document (L16). */
export const SHARE_UNSEEN_ENTRIES_MAX = 3;

/** The oldest waiting send of a document from a sender that wrote no entry: the one a summary line names. */
function firstUnwritten(shareLocalId: string, senderParticipantId: string, filename: string): string | null {
  const rows = db()
    .prepare(
      `SELECT send_id FROM share_sends
        WHERE share_local_id = ? AND sender_participant_id = ? AND filename = ? AND direction = 'received'
          AND waiting = 1 AND entry_written = 0 AND state = 'arrived'
        ORDER BY created_at, rowid`,
    )
    .all(shareLocalId, senderParticipantId, filename) as Row[];
  const ids = rows.map((row) => String(row.send_id));
  return ids.find((sendId) => !isNoteUnderway({ shareLocalId, senderParticipantId, sendId, filename })) ?? null;
}

async function receiverDetails(
  share: ShareRecord,
  row: ShareSendRecord,
  incoming: { workspaceId: string; path: string },
  copySha256: string | null,
  copyPlace: { workspaceId: string; path: string } | null,
) {
  if (
    row.details?.kind !== "unmeasured" ||
    row.details.why !== "no_base_bytes" ||
    !row.builtOnSha256 ||
    !share.localSessionKey
  ) {
    return null;
  }
  const sessionKey = share.localSessionKey;
  const landed = findLandedSendWithHash(share.localId, row.filename, row.builtOnSha256);
  const basePlace =
    landed?.incomingPath && landed.sendId !== row.sendId
      ? { workspaceId: incoming.workspaceId, path: landed.incomingPath }
      : copySha256 === row.builtOnSha256
        ? copyPlace
        : null;
  if (!basePlace) {
    return null;
  }
  const [base, next] = await Promise.all([
    readPlaceForDiff({ share, sessionKey, place: basePlace, sha256: row.builtOnSha256 }),
    readPlaceForDiff({ share, sessionKey, place: incoming, sha256: row.sha256 }),
  ]);
  if (!base || !next) {
    return null;
  }
  return buildSendDetails({ base, next, computedBy: "receiver" });
}

function facts(
  share: ShareRecord,
  sender: ShareRosterMember,
  row: ShareSendRecord,
  extra: Partial<ShareAnnouncementFacts>,
): ShareAnnouncementFacts {
  return {
    event: "arrived",
    shareLocalId: share.localId,
    shareId: share.shareId,
    shareName: share.name,
    sender,
    senderIsSelf: false,
    filename: row.filename,
    sendId: row.sendId,
    sha256: row.sha256,
    builtOnSha256: row.builtOnSha256,
    size: row.size,
    note: row.note,
    details: row.details,
    workspaceId: null,
    ...extra,
  };
}

/** The note of a landed send is in the chat, or not: a turn that read it has seen the send too. */
async function settleNote(row: ShareSendRecord, sessionKey: string, result: PassiveEntryResult) {
  const deps = shareFilesDeps();
  try {
    if (result !== "failed") {
      await updateShareSend(row, { entryWritten: true, ...(result === "read" ? { waiting: false } : {}) }, deps.now());
    }
    if (result === "read") {
      deps.emitChanged({ sessionKey });
    }
  } catch (error) {
    log.warn(`evt=share-note-not-recorded send=${row.sendId}: ${String(error)}`);
  } finally {
    noteSettled(row);
  }
}

/** Write a landed send's one note into the chat. */
async function announceArrival(
  share: ShareRecord,
  sender: ShareRosterMember,
  row: ShareSendRecord,
  sessionKey: string,
  incoming: { workspaceId: string; path: string },
  mayInject: () => Promise<boolean>,
): Promise<{ steered: boolean; earlierSendId: string | null }> {
  const deps = shareFilesDeps();
  const now = deps.now();
  const key = { shareLocalId: share.localId, senderParticipantId: row.senderParticipantId, sendId: row.sendId };
  const doc = findShareDocumentByName(share.localId, row.filename);
  const copy = doc ? await readCopyHash(share, doc) : null;
  const sync: ShareSyncWord = decideShareSync({
    copySha256: copy?.sha256 ?? null,
    sha256: row.sha256,
    builtOnSha256: row.builtOnSha256,
  });
  // Diverged only by sends this side has not taken in: the copy is what it was
  // last in step with, and the send is built on an earlier one received here.
  // That one's words say behind, and its file stays for the agent to read (O6).
  const earlier =
    sync === "diverged" && row.builtOnSha256 && copy && copy.sha256 === doc?.baseSha256
      ? findReceivedSendWithHash(share.localId, row.filename, row.builtOnSha256, row.sendId)
      : null;
  const computed = await receiverDetails(
    share,
    row,
    incoming,
    copy?.sha256 ?? null,
    doc?.workspaceId && doc.path ? { workspaceId: doc.workspaceId, path: doc.path } : null,
  );
  if (computed) {
    await updateShareSend(key, { details: computed }, now);
  }
  const written =
    unseenEntriesFor(share.localId, row.senderParticipantId, row.filename) +
    notesUnderwayFor(share.localId, row.senderParticipantId, row.filename);
  let entry: ReturnType<typeof composeShareAnnouncementEntry> | null = null;
  if (written < SHARE_UNSEEN_ENTRIES_MAX) {
    entry = composeShareAnnouncementEntry(
      facts(
        share,
        sender,
        { ...row, details: computed ?? row.details },
        {
          workspaceId: incoming.workspaceId,
          incomingPath: incoming.path,
          ...(doc?.path ? { copyPath: doc.path } : {}),
          ...(doc?.path && doc.workspaceId ? { copyWorkspaceId: doc.workspaceId } : {}),
          sync,
          ...(earlier ? { earlierSend: { sendId: earlier.sendId, incomingPath: earlier.incomingPath } } : {}),
        },
      ),
    );
  } else if (firstUnwritten(share.localId, row.senderParticipantId, row.filename) === row.sendId) {
    const more = composeShareAnnouncementEntry(
      facts(share, sender, row, { event: "more", workspaceId: incoming.workspaceId }),
    );
    entry = {
      ...more,
      idempotencyKey: `share-announcement-more:${share.shareId}:${row.senderParticipantId}:${row.filename}:${row.sendId}`,
    };
  }
  let steered = false;
  if (entry) {
    const arrived = entry.data.event === "arrived";
    const settled: Array<Promise<void>> = [];
    if (arrived) {
      noteUnderway(row);
    }
    const outcome = await deps
      .deliverPassive({ sessionKey, ...entry }, mayInject, {
        ...SHARE_MEMBER_INPUT,
        afterWrite: () => recordShareNoteTurnStart(sessionKey),
        ...(arrived
          ? { onSettled: (result: PassiveEntryResult) => void settled.push(settleNote(row, sessionKey, result)) }
          : {}),
      })
      .catch(() => {
        noteSettled(row);
        return "skipped" as const;
      });
    steered = outcome === "steered";
    await Promise.all(settled);
  }
  return { steered, earlierSendId: earlier?.sendId ?? null };
}

async function settleArrived(
  share: ShareRecord,
  sender: ShareRosterMember,
  row: ShareSendRecord,
  publishedRef: string | undefined,
) {
  const deps = shareFilesDeps();
  const now = deps.now();
  const sessionKey = share.localSessionKey;
  const key = { shareLocalId: share.localId, senderParticipantId: row.senderParticipantId, sendId: row.sendId };
  const incoming = publishedRef ? decodeA2aTransferPublishedRef(publishedRef) : null;
  if (!incoming || !sessionKey) {
    await updateShareSend(key, { state: "failed", stateReason: "destination_unavailable" }, now);
    return;
  }
  // A share that is over tells its chat nothing more: the file is where it landed, and nothing waits for a turn.
  const live = isShareLive(share, now);
  await updateShareSend(key, { state: "arrived", incomingPath: incoming.path, waiting: live }, now);
  if (!live) {
    return;
  }
  const { steered, earlierSendId } = await announceArrival(share, sender, row, sessionKey, incoming, () =>
    deps.reserveJoin(sessionKey, sender.keyId),
  );
  for (const older of supersededIncoming(share.localId, row.senderParticipantId, row.filename, row.sendId)) {
    if (
      older.sendId !== earlierSendId &&
      older.incomingPath &&
      (await removeIncomingFolder({ workspaceId: incoming.workspaceId, incomingPath: older.incomingPath }))
    ) {
      await updateShareSend(
        { shareLocalId: share.localId, senderParticipantId: older.senderParticipantId, sendId: older.sendId },
        { incomingPath: null },
        now,
      );
    }
  }
  // The join wake is the owner's to fire (code review AG-2): a stored join row
  // from anyone else lands as an ordinary arrival on the card. It is held while
  // a turn runs and skipped once every first copy exists (join-wake.ts).
  if (row.reason === "join" && sender.isOwner && (await onShareJoinSendSettled(sessionKey, share, now))) {
    return;
  }
  await noteShareChatArrival({
    sessionKey,
    shareLocalId: share.localId,
    senderParticipantId: row.senderParticipantId,
    kind: "send",
    steered,
  });
}

/**
 * After a restart: write the note of every landed send that waits without one, once each. A note already in the
 * transcript is not written again, so these are appended, never steered.
 */
export async function announceUnwrittenArrivals(): Promise<void> {
  const now = shareFilesDeps().now();
  for (const row of unwrittenArrivals()) {
    const share = getShareByLocalId(row.shareLocalId);
    const sender = share ? getShareRosterMember(share.localId, row.senderParticipantId) : null;
    const landing = share ? resolveShareFilesLanding(share, row.senderParticipantId, row.sendId) : null;
    if (share && isShareLive(share, now) && sender && landing && row.incomingPath && !isNoteUnderway(row)) {
      const incoming = { workspaceId: landing.workspaceId, path: row.incomingPath };
      await announceArrival(share, sender, row, landing.sessionKey, incoming, async () => false);
    }
  }
}

async function settleFailed(
  share: ShareRecord,
  sender: ShareRosterMember | null,
  row: ShareSendRecord,
  reason: string,
) {
  const deps = shareFilesDeps();
  const now = deps.now();
  await updateShareSend(
    { shareLocalId: share.localId, senderParticipantId: row.senderParticipantId, sendId: row.sendId },
    { state: "failed", stateReason: reason },
    now,
  );
  const sessionKey = share.localSessionKey;
  if (!sender || !sessionKey || !isShareLive(share, now)) {
    return;
  }
  const entry = composeShareAnnouncementEntry(facts(share, sender, row, { event: "failed", reason }));
  // As the refusal: steered or recorded, never queued behind a running turn.
  await deps
    .deliverPassive({ sessionKey, ...entry }, () => deps.reserveJoin(sessionKey, sender.keyId), {
      ...SHARE_MEMBER_INPUT,
      afterWrite: () => recordShareNoteTurnStart(sessionKey),
    })
    .catch(() => "skipped" as const);
}

/** The consumer's inbound handler: read the set's status and settle its row once. */
export async function settleInboundShareSet(setId: string): Promise<void> {
  const status = shareFilesConsumer()?.shared()?.component.status(setId);
  if (!status || status.direction !== "inbound" || (status.state !== "arrived" && status.state !== "failed")) {
    return;
  }
  const share = shareForPurpose(status.purpose);
  const row = share ? receivedSendBySet(share.localId, setId) : null;
  if (!share || !row || (row.state !== "fetching" && row.state !== "announced")) {
    return;
  }
  const sender = getShareRosterMember(share.localId, row.senderParticipantId);
  if (status.state === "arrived" && sender) {
    const file = status.files.find((entry) => entry.state === "arrived" && typeof entry.publishedRef === "string");
    await settleArrived(share, sender, row, file?.publishedRef);
  } else {
    await settleFailed(share, sender, row, status.reason ?? "failed");
  }
  log.info(
    `evt=share-send-settled share=${share.shareId} state=${getShareSend(share.localId, row.senderParticipantId, row.sendId)?.state ?? "gone"}`,
  );
  shareFilesDeps().emitChanged({
    shareId: share.shareId,
    ...(share.localSessionKey ? { sessionKey: share.localSessionKey } : {}),
  });
}
