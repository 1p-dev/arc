/**
 * Asking a member for a document, and answering such an ask (planning/
 * shared-documents D20 as amended; security review finding 7).
 *
 * A fetch never offers the live copy. The asked side snapshots its copy
 * through the same safe open and eligibility check a send runs, and offers it
 * to the asker alone only when its hash is the hash of the last send this side
 * made of that document; otherwise the snapshot goes and the answer is
 * `no_sent_copy` with that last sent hash (null when it never sent one), so
 * the asker can tell behind from diverged. Unsent edits never leave on their
 * own. An answered fetch is one sends row (direction sent, state fetched,
 * naming the asker) that the sends list shows.
 */

import { randomUUID } from "node:crypto";
import { requireNarrowing } from "../authority.js";
import { postShareVerb } from "../client.js";
import type { ShareFetchAskedAnswer, ShareFilesRpcAnswer } from "../files-hooks.js";
import { releaseOutboxSnapshot } from "../outbox.js";
import { readShareFilename, sharePeerId } from "../paths.js";
import { noteShareTouched } from "../presence.js";
import { findShareDocumentByName } from "../store-documents.js";
import { getShareRosterMember } from "../store-roster.js";
import type { ShareRecord, ShareRosterMember } from "../store-rows.js";
import { getShare } from "../store.js";
import { SHARE_WIRE_VERSION, type ShareAuthority, type ShareRefusal } from "../types.js";
import { shareFilesConsumer } from "./consumer-instance.js";
import { shareFilesDeps } from "./deps.js";
import { SHARE_FILES_PURPOSE_KIND } from "./destination.js";
import { snapshotOwnCopy } from "./send-copy.js";
import { dispatchShareSend, newShareChain } from "./send-dispatch.js";
import { lastSentSend } from "./sends-queries.js";

/** At most this many sets to one member at once, fetch answers included (D2, finding 8). */
export const SHARE_OPEN_SETS_PER_MEMBER = 4;

function refuse(code: ShareRefusal["code"], message: string): ShareRefusal {
  return { ok: false, code, message };
}

/** The tool's `fetch`: ask one member for what it last sent of a document. */
export async function requestShareFetch(params: {
  authority: ShareAuthority;
  shareId: string;
  filename: string;
  participantId: string;
}): Promise<ShareFilesRpcAnswer> {
  const lookup = getShare(params.shareId);
  if (!lookup.ok) {
    return refuse(lookup.code, lookup.message);
  }
  const share = lookup.share;
  const allowed = requireNarrowing(params.authority, share);
  if (!allowed.ok) {
    return allowed;
  }
  const member = getShareRosterMember(share.localId, params.participantId);
  if (!member || member.isSelf) {
    return refuse("member_not_found", "Fetch from another member of this share, by its participant id.");
  }
  const reading = readShareFilename(params.filename.normalize("NFC"));
  if (!reading.ok) {
    return refuse("unsafe_path", "That is not a document name this share can hold.");
  }
  const answer = await postShareVerb(share.localId, member.participantId, "fetch", {
    v: SHARE_WIRE_VERSION,
    requestId: randomUUID(),
    filename: reading.filename,
    rosterNumber: share.rosterNumber,
  });
  if (share.localSessionKey) {
    noteShareTouched({ sessionKey: share.localSessionKey, shareLocalId: share.localId });
  }
  if (answer.ok) {
    return typeof answer.body.sendId === "string"
      ? { ok: true, delivered: true, sendId: answer.body.sendId }
      : { ok: true, delivered: false, reason: "bad_answer" };
  }
  const lastSentSha256 = typeof answer.body?.lastSentSha256 === "string" ? answer.body.lastSentSha256 : null;
  return {
    ok: true,
    delivered: false,
    reason: answer.status === null ? "unreachable" : answer.reason,
    ...(answer.reason === "no_sent_copy" ? { lastSentSha256 } : {}),
  };
}

function openSetsTo(share: ShareRecord, member: ShareRosterMember): number {
  try {
    const consumer = shareFilesConsumer();
    const sets =
      consumer?.shared()?.component.list({
        peerId: sharePeerId(share.shareId, member.participantId),
        direction: "outbound",
        active: true,
        summary: true,
      }) ?? [];
    return sets.filter((set) => set.purpose.kind === SHARE_FILES_PURPOSE_KIND && set.purpose.ref === share.localId)
      .length;
  } catch {
    return SHARE_OPEN_SETS_PER_MEMBER;
  }
}

/** A verified `fetch` from a member: the last sent bytes, if the copy still has them (finding 7). */
export async function answerShareFetch(params: {
  share: ShareRecord;
  sender: ShareRosterMember;
  body: { requestId: string; filename: string };
}): Promise<ShareFetchAskedAnswer> {
  const { share, sender } = params;
  const reading = readShareFilename(params.body.filename);
  if (!reading.ok) {
    return { ok: false, reason: "unsafe_path" };
  }
  const doc = findShareDocumentByName(share.localId, reading.filename);
  if (!doc) {
    return { ok: false, reason: "document_unknown" };
  }
  if (doc.state !== "on") {
    return { ok: false, reason: "document_off" };
  }
  if (!doc.workspaceId || !doc.path || !share.localSessionKey) {
    return { ok: false, reason: "no_copy" };
  }
  const last = lastSentSend(share.localId, doc.filename);
  if (!last) {
    return { ok: false, reason: "no_sent_copy" };
  }
  if (openSetsTo(share, sender) >= SHARE_OPEN_SETS_PER_MEMBER) {
    return { ok: false, reason: "busy" };
  }
  const snapshot = await snapshotOwnCopy({
    share,
    sessionKey: share.localSessionKey,
    copy: { workspaceId: doc.workspaceId, path: doc.path },
    sendId: randomUUID(),
  });
  if (!snapshot.ok) {
    return { ok: false, reason: snapshot.code === "too_large" ? "too_large" : "no_copy" };
  }
  if (snapshot.sha256 !== last.sha256) {
    await releaseOutboxSnapshot(snapshot.sendTag);
    return { ok: false, reason: "no_sent_copy", lastSentSha256: last.sha256 };
  }
  const now = shareFilesDeps().now();
  await dispatchShareSend({
    share,
    snapshot,
    filename: doc.filename,
    note: last.note,
    details: last.details ?? { kind: "unmeasured", why: "no_base" },
    builtOnSha256: last.builtOnSha256,
    reason: "fetch",
    newDocument: false,
    chain: newShareChain(),
    recipients: [sender],
    requesterParticipantId: sender.participantId,
    now,
  });
  shareFilesDeps().emitChanged({
    shareId: share.shareId,
    ...(share.localSessionKey ? { sessionKey: share.localSessionKey } : {}),
  });
  return { ok: true, sendId: snapshot.sendId };
}
