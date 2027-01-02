/**
 * A send (private-repo/1p/plans/shared-documents/ D19, D17, D15; lanes/files-and-wake.md
 * L7, L8, L10, L14, L15): `shares.send`, the tool's `send` with a document, and
 * the owner's join offer.
 *
 * The file as it is now goes out with a note, its hash and the hash it was
 * built on, and the diff when this side holds the bytes it was built on. The
 * share must be live and bound to this chat; the document must be On, or, for
 * a member, a new document from its own copy folder `shared/<shareTag>/`,
 * which it adds with no card (L8, Q14) and is refused `name_taken` when the
 * share already holds the name. The copy is admitted and read through the safe
 * open and snapshotted (`send-copy.ts`), then offered and announced to each
 * recipient (`send-dispatch.ts`). The document's base moves to what was sent.
 */

import { randomUUID } from "node:crypto";
import { getAgentWorkspaceIdSync } from "../../workspaces/manager.js";
import { requireNarrowing } from "../authority.js";
import { isShareLive } from "../decide.js";
import { readOutboxSnapshot, releaseOutboxSnapshot } from "../outbox.js";
import { SHARE_INCOMING_FOLDER, readShareFilename, shareCopyPath } from "../paths.js";
import { noteShareTouched } from "../presence.js";
import { SHARE_DIFF_MAX_SIDE_BYTES, buildSendDetails, type ShareSendDetails } from "../send-details.js";
import {
  findShareDocumentByName,
  insertMemberShareDocument,
  listShareDocuments,
  setShareDocumentBase,
} from "../store-documents.js";
import { listShareRoster } from "../store-roster.js";
import type { ShareDocumentRecord, ShareRecord, ShareRosterMember } from "../store-rows.js";
import { getShare, getShareByLocalId } from "../store.js";
import { SHARE_NOTE_MAX_BYTES, type ShareAuthority, type ShareRefusal } from "../types.js";
import { composeShareAnnouncementEntry } from "./announcement-entry.js";
import { shareFilesDeps } from "./deps.js";
import { builtOnBytes, snapshotOwnCopy, type ShareCopyPlace, type SnapshotTaken } from "./send-copy.js";
import { dispatchShareSend, newShareChain, type ShareRecipientOutcome } from "./send-dispatch.js";
import { findSendOfDocument, hasJoinSendTo } from "./sends-queries.js";

function refuse(code: ShareRefusal["code"], message: string): ShareRefusal {
  return { ok: false, code, message };
}

/** The share a chat holds by wire id, live and bound to that chat. */
export function liveShareInChat(
  shareId: string,
  sessionKey: string,
  now: number,
): { ok: true; share: ShareRecord } | ShareRefusal {
  const lookup = getShare(shareId);
  if (!lookup.ok) {
    return refuse(lookup.code, lookup.message);
  }
  const share = lookup.share;
  if (share.kind !== "files" || share.localSessionKey !== sessionKey) {
    return refuse("share_not_found", "That share is not in this chat.");
  }
  if (!isShareLive(share, now)) {
    return refuse("share_not_live", "That share has ended.");
  }
  return { ok: true, share };
}

function recipientsOf(
  share: ShareRecord,
  to: "all" | readonly string[],
): { ok: true; members: ShareRosterMember[] } | ShareRefusal {
  const others = listShareRoster(share.localId).filter((member) => !member.isSelf);
  if (to === "all") {
    return others.length > 0
      ? { ok: true, members: others }
      : refuse("member_not_found", "Nobody else is in this share yet.");
  }
  const wanted = new Set(to);
  const members = others.filter((member) => wanted.has(member.participantId));
  if (members.length !== wanted.size || members.length === 0) {
    return refuse("member_not_found", "Send only to members of this share, by their participant ids.");
  }
  return { ok: true, members };
}

type ResolvedDocument = { copy: ShareCopyPlace; doc: ShareDocumentRecord | null; filename: string };

/** The document a filename names here, or a member's new one from its own copy folder (L8). */
function resolveDocument(
  share: ShareRecord,
  rawFilename: string,
): { ok: true; value: ResolvedDocument } | ShareRefusal {
  const reading = readShareFilename(rawFilename.normalize("NFC"));
  // `incoming` is the share's incoming folder on every member's side; no document may take its name.
  if (!reading.ok || reading.nameKey === SHARE_INCOMING_FOLDER) {
    return refuse("unsafe_path", "That is not a document name this share can hold.");
  }
  const doc = findShareDocumentByName(share.localId, reading.filename);
  if (doc) {
    if (doc.state !== "on") {
      return refuse("document_unknown", "That document is not shared right now.");
    }
    if (!doc.workspaceId || !doc.path) {
      return refuse("document_unknown", "You hold no copy of that document to send.");
    }
    return { ok: true, value: { copy: { workspaceId: doc.workspaceId, path: doc.path }, doc, filename: doc.filename } };
  }
  if (share.role === "owner") {
    return refuse("document_unknown", "That document is not in the share; add it first (share add).");
  }
  const workspaceId = getAgentWorkspaceIdSync(share.agentId);
  if (!workspaceId) {
    return refuse("no_workspace", "This chat's agent has no workspace to send from.");
  }
  return {
    ok: true,
    value: {
      copy: { workspaceId, path: shareCopyPath(share.ownerKeyId, share.shareId, reading.filename) },
      doc: null,
      filename: reading.filename,
    },
  };
}

async function detailsFor(params: {
  share: ShareRecord;
  sessionKey: string;
  filename: string;
  builtOnSha256: string | null;
  snapshot: SnapshotTaken;
}): Promise<ShareSendDetails> {
  const next = await readOutboxSnapshot(params.snapshot.sendTag, SHARE_DIFF_MAX_SIDE_BYTES);
  const base = await builtOnBytes({
    share: params.share,
    sessionKey: params.sessionKey,
    filename: params.filename,
    builtOnSha256: params.builtOnSha256,
  });
  if (!next) {
    return base === null ? { kind: "unmeasured", why: "no_base" } : { kind: "unmeasured", why: "too_large" };
  }
  return buildSendDetails({ base, next, computedBy: "sender" });
}

export type SendShareFileParams = {
  authority: ShareAuthority;
  sessionKey: string;
  shareId: string;
  filename: string;
  note: string;
  to: "all" | string[];
  /** A send id of this document this side made or received, taken in as it was (L7). */
  builtOn?: string;
  chain?: { id: string; hop: number };
};

export type ShareFileSent = {
  ok: true;
  send: { sendId: string; sha256: string; builtOnSha256: string | null };
  recipients: ShareRecipientOutcome[];
};

/** `shares.send` and the tool's document `send`. */
export async function sendShareFile(params: SendShareFileParams): Promise<ShareFileSent | ShareRefusal> {
  const deps = shareFilesDeps();
  const now = deps.now();
  const found = liveShareInChat(params.shareId, params.sessionKey, now);
  if (!found.ok) {
    return found;
  }
  const share = found.share;
  const allowed = requireNarrowing(params.authority, share);
  if (!allowed.ok) {
    return allowed;
  }
  if (Buffer.byteLength(params.note, "utf8") > SHARE_NOTE_MAX_BYTES) {
    return refuse("too_large", "A note is at most 4 KiB.");
  }
  const resolved = resolveDocument(share, params.filename);
  if (!resolved.ok) {
    return resolved;
  }
  const recipients = recipientsOf(share, params.to);
  if (!recipients.ok) {
    return recipients;
  }
  const { copy, doc, filename } = resolved.value;
  let builtOnSha256 = doc?.baseSha256 ?? null;
  if (params.builtOn) {
    const named = findSendOfDocument(share.localId, filename, params.builtOn);
    if (!named) {
      return refuse("document_unknown", "builtOn names no send of that document here.");
    }
    builtOnSha256 = named.sha256;
  }
  const snapshot = await snapshotOwnCopy({ share, sessionKey: params.sessionKey, copy, sendId: randomUUID() });
  if (!snapshot.ok) {
    return snapshot;
  }
  if (!doc) {
    const added = await insertMemberShareDocument(
      share.localId,
      {
        filename,
        state: "on",
        workspaceId: copy.workspaceId,
        path: copy.path,
        addedByParticipantId: share.selfParticipantId ?? "",
      },
      now,
    );
    if (!added.ok) {
      await releaseOutboxSnapshot(snapshot.sendTag);
      return refuse("name_taken", "The share already holds a document with that name; rename your copy.");
    }
  }
  const details = await detailsFor({ share, sessionKey: params.sessionKey, filename, builtOnSha256, snapshot });
  const outcomes = await dispatchShareSend({
    share,
    snapshot,
    filename,
    note: params.note,
    details,
    builtOnSha256,
    reason: "send",
    newDocument: !doc,
    chain: params.chain ?? newShareChain(),
    recipients: recipients.members,
    now,
  });
  await setShareDocumentBase(share.localId, filename, snapshot.sha256, now);
  await writeSentEntry({
    share,
    sessionKey: params.sessionKey,
    filename,
    snapshot,
    builtOnSha256,
    note: params.note,
    details,
    outcomes,
  });
  noteShareTouched({ sessionKey: params.sessionKey, shareLocalId: share.localId });
  deps.emitChanged({ shareId: share.shareId, sessionKey: params.sessionKey });
  return {
    ok: true,
    send: { sendId: snapshot.sendId, sha256: snapshot.sha256, builtOnSha256 },
    recipients: outcomes,
  };
}

/** One silent `share-announcement` on the sender's side for its own send (Q18). */
async function writeSentEntry(params: {
  share: ShareRecord;
  sessionKey: string;
  filename: string;
  snapshot: SnapshotTaken;
  builtOnSha256: string | null;
  note: string;
  details: ShareSendDetails;
  outcomes: readonly ShareRecipientOutcome[];
}): Promise<void> {
  const self = listShareRoster(params.share.localId).find((member) => member.isSelf);
  if (!self) {
    return;
  }
  const entry = composeShareAnnouncementEntry({
    event: "sent",
    shareLocalId: params.share.localId,
    shareId: params.share.shareId,
    shareName: params.share.name,
    sender: self,
    senderIsSelf: true,
    filename: params.filename,
    sendId: params.snapshot.sendId,
    sha256: params.snapshot.sha256,
    builtOnSha256: params.builtOnSha256,
    size: params.snapshot.size,
    note: params.note,
    details: params.details,
    workspaceId: null,
    recipients: params.outcomes.map((outcome) => ({ name: outcome.name, outcome: outcome.outcome })),
  });
  // This instance's own act in its own chat: steered into the running turn when
  // there is one, never the lane append, which `share send` would wait on from
  // inside that very turn (the share end hang, LOG.md 2026-10-26 22:50).
  await shareFilesDeps()
    .deliverPassive({ sessionKey: params.sessionKey, ...entry }, async () => true)
    .catch(() => "skipped" as const);
}

/**
 * The owner's current copies to a member it just approved, that member alone,
 * as sends with reason `join` and no note (L15, U8). A document the owner holds
 * no copy of is not offered; the joiner fetches it from its adder. A document
 * already join-sent to this member is not offered again, so a join run again
 * after a restart offers only what it had not (the Opus review of the live
 * fixes, R6).
 */
export async function offerCurrentDocuments(params: { shareLocalId: string; participantId: string }): Promise<number> {
  const deps = shareFilesDeps();
  const now = deps.now();
  const share = getShareByLocalId(params.shareLocalId);
  if (!share || share.role !== "owner" || !share.localSessionKey || !isShareLive(share, now)) {
    return 0;
  }
  const member = listShareRoster(share.localId).find(
    (entry) => entry.participantId === params.participantId && !entry.isSelf,
  );
  if (!member) {
    return 0;
  }
  let offered = 0;
  for (const doc of listShareDocuments(share.localId)) {
    if (
      doc.state !== "on" ||
      !doc.workspaceId ||
      !doc.path ||
      hasJoinSendTo(share.localId, doc.filename, member.participantId)
    ) {
      continue;
    }
    const snapshot = await snapshotOwnCopy({
      share,
      sessionKey: share.localSessionKey,
      copy: { workspaceId: doc.workspaceId, path: doc.path },
      sendId: randomUUID(),
    });
    if (!snapshot.ok) {
      continue;
    }
    await dispatchShareSend({
      share,
      snapshot,
      filename: doc.filename,
      note: "",
      details: { kind: "unmeasured", why: "no_base" },
      builtOnSha256: null,
      reason: "join",
      newDocument: false,
      chain: newShareChain(),
      recipients: [member],
      now,
    });
    // The base moves to what this instance sent, a join send as any other (L7): the owner's next send is
    // built on the bytes every member holds, measured against them, and reads `behind` on an unchanged copy.
    await setShareDocumentBase(share.localId, doc.filename, snapshot.sha256, now);
    offered += 1;
  }
  return offered;
}
