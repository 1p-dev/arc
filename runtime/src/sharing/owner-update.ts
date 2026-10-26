/**
 * The owner's settings update (A21): documents on or off, expiry, name and the
 * presence switch, classified by the one classifier and applied after the
 * service checked the authority for that class. Documents, expiry and name
 * move the roster; presence is this side's alone.
 */

import { getA2aOpenPublicationByShareId } from "../a2a/open/store.js";
import { classifyShareUpdate, expiryFromDays, type ShareUpdatePatch } from "./decide.js";
import { startShareDeliveries } from "./deliveries.js";
import { emitSharesChanged } from "./events.js";
import { appendShareNotice } from "./notices.js";
import { publishShareRoster } from "./roster-push.js";
import { listShareDocuments, setShareDocumentStateInTransaction } from "./store-documents.js";
import { bumpRosterNumberInTransaction, markRosterPushDueInTransaction } from "./store-roster.js";
import type { ShareRecord } from "./store-rows.js";
import { getShareByLocalId, runShareTransaction, updateShareInTransaction } from "./store.js";
import type { ShareRefusal } from "./types.js";
import { readShareName, SHARE_NAME_RULE } from "./wire.js";

/**
 * Apply a settings patch the caller has authorised for its class. Documents
 * on or off, expiry and name move the roster; presence is this side's alone.
 */
export async function applyOwnedShareUpdate(
  share: ShareRecord,
  patch: Omit<ShareUpdatePatch, "addTabs" | "agent">,
  by: "operator" | "agent",
  now: number,
): Promise<{ ok: true; share: ShareRecord } | ShareRefusal> {
  // The members' reader of the name, before the row holds it (W-3).
  const name = patch.name?.trim() ? readShareName(patch.name) : undefined;
  if (name === null) {
    return { ok: false, code: "invalid_settings", message: SHARE_NAME_RULE };
  }
  const documents = listShareDocuments(share.localId);
  const ownerDocs = new Set(
    documents.filter((doc) => doc.addedByParticipantId === share.ownerParticipantId).map((doc) => doc.filename),
  );
  const changed: Array<{ filename: string; state: "on" | "off" }> = [];
  let rosterMoves = false;
  await runShareTransaction((database) => {
    for (const doc of patch.documents ?? []) {
      if (
        ownerDocs.has(doc.filename) &&
        setShareDocumentStateInTransaction(database, share.localId, doc.filename, doc.state, now)
      ) {
        changed.push(doc);
      }
    }
    const expiresAt = patch.expiresInDays === undefined ? undefined : expiryFromDays(patch.expiresInDays, now);
    updateShareInTransaction(
      database,
      share.localId,
      {
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(patch.showPresence !== undefined ? { showPresence: patch.showPresence } : {}),
      },
      now,
    );
    rosterMoves = changed.length > 0 || expiresAt !== undefined || (name !== undefined && name !== share.name);
    if (rosterMoves) {
      bumpRosterNumberInTransaction(database, share.localId, now);
      markRosterPushDueInTransaction(database, share.localId, null, now);
    }
  });
  const updated =
    (rosterMoves ? await publishShareRoster(share.localId, now) : getShareByLocalId(share.localId)) ?? share;
  for (const doc of changed) {
    await appendShareNotice({
      sessionKey: share.localSessionKey,
      event: doc.state === "on" ? "document-on" : "document-off",
      shareId: share.shareId,
      shareName: updated.name,
      by,
      documents: [{ filename: doc.filename }],
      idempotencyKey: `share-notice:${share.shareId}:${updated.rosterNumber}:${doc.filename}:${doc.state}`,
      now,
    });
  }
  if (rosterMoves) {
    // The members hear through the detached sender; this returns first (LOG.md 2026-10-26 22:50, rule three).
    startShareDeliveries(share.localId, now);
  }
  emitSharesChanged({ shareId: share.shareId, sessionKey: share.localSessionKey });
  return { ok: true, share: updated };
}

/** The class of a patch for this share, by the one classifier; a public link's arm reads the link as it stands. */
export function classifyOwnedShareUpdate(share: ShareRecord, patch: ShareUpdatePatch, now: number) {
  return classifyShareUpdate(
    {
      expiresAt: share.expiresAt,
      name: share.name,
      showPresence: share.showPresence,
      documents: listShareDocuments(share.localId),
      agent: share.kind === "agent" ? getA2aOpenPublicationByShareId(share.shareId) : null,
    },
    patch,
    now,
  );
}
