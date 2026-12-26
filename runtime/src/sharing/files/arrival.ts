/**
 * A member's send, announced (private-repo/1p/plans/shared-documents/ D2, D16; lanes/files-
 * and-wake.md L8, "Arrival"; findings 8, 10 and 26).
 *
 * Core's member route has proved the sender against the roster. This reads the
 * announcement, decides whether this side will take the file at all, and only
 * then accepts the transfer, landing it in this side's own incoming folder.
 * Every refusal is decided before `accept` and before a byte lands:
 *
 * - a name this share holds from another adder, or in another spelling, is
 *   `name_taken` (L8); a document the share does not hold is `document_unknown`
 *   unless the sender adds it with this send; an Off document is `document_off`;
 * - a new document past 200 in the share or 50 added by one member is
 *   `document_cap`; a send that would take the share's incoming tree past
 *   1 GiB, or this instance's past the smaller of 8 GiB and a tenth of the
 *   landing volume, is `too_large` (finding 10). These two write one
 *   `share-announcement` the agent reads, naming the file, the cap and the
 *   sender as a foreign agent;
 * - four sets from one member on their way at once, then `busy`.
 *
 * The verdict back to the sender is the wake's prediction: `taken_up` when a
 * turn will take it in (Always, or a running turn that takes a member's input
 * now), else `waiting`. The answer stays on the send's row, so the same send
 * announced again hears it again, whatever has moved here since.
 */

import fs from "node:fs/promises";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { workspaceGet } from "../../workspaces/manager.js";
import type { ShareSendAnnouncedAnswer } from "../files-hooks.js";
import { SHARE_MEMBER_INPUT } from "../member-input.js";
import { shareCopyPath } from "../paths.js";
import { insertReceivedSend, readAnnounceAnswer, updateShareSend } from "../sends.js";
import { findShareDocumentByName, insertMemberShareDocument, listShareDocuments } from "../store-documents.js";
import type { ShareRecord, ShareRosterMember } from "../store-rows.js";
import { SHARE_DOCUMENT_MAX_BYTES, SHARE_MAX_DOCUMENTS, type ShareWireRefusal } from "../types.js";
import { composeShareAnnouncementEntry } from "./announcement-entry.js";
import { parseShareSendAnnouncement, type DeclaredShareSend, type ShareSendAnnouncement } from "./announcement-wire.js";
import { writeShareChatChain } from "./budget-store.js";
import { shareFilesConsumer } from "./consumer-instance.js";
import { shareFilesDeps } from "./deps.js";
import { encodeShareFilesDestination, resolveShareFilesLanding } from "./destination.js";
import { recordShareNoteTurnStart } from "./running-turn.js";
import { instanceIncomingBytes, openInboundSends, shareIncomingBytes } from "./sends-queries.js";
import { readShareAlways } from "./wake-cards.js";

const log = createSubsystemLogger("sharing/files");

const GIB = 1024 * 1024 * 1024;
/** One member adds at most this many documents to a share (finding 10). */
export const SHARE_MEMBER_ADDED_DOCUMENTS_MAX = 50;
/** A share's incoming tree holds at most this (finding 10). */
export const SHARE_INCOMING_BYTES_PER_SHARE = GIB;
/** This instance's incoming trees hold at most the smaller of this and a tenth of the volume (finding 10). */
export const SHARE_INCOMING_BYTES_PER_INSTANCE = 8 * GIB;
/** Sets from one member on their way at once (D2). */
export const SHARE_INBOUND_SETS_PER_MEMBER = 4;

export type ArrivalDeps = {
  /** A tenth of the landing volume's size, in bytes; null when it cannot be measured. */
  volumeTenth: (workspaceId: string) => Promise<number | null>;
};

const DEFAULT_ARRIVAL_DEPS: ArrivalDeps = {
  volumeTenth: async (workspaceId) => {
    try {
      const workspace = await workspaceGet(workspaceId);
      if (!workspace?.localPath) {
        return null;
      }
      const stats = await fs.statfs(workspace.localPath);
      return Math.floor((stats.blocks * stats.bsize) / 10);
    } catch {
      return null;
    }
  },
};

let acceptChain: Promise<unknown> = Promise.resolve();

/** `accept` calls one at a time, so two announcements cannot race one destination. */
function serialised<T>(work: () => Promise<T>): Promise<T> {
  const next = acceptChain.then(work, work);
  acceptChain = next.catch(() => undefined);
  return next;
}

type Refused = { ok: false; reason: ShareWireRefusal; capNote?: string };

function capRefusal(reason: "document_cap" | "too_large", capNote: string): Refused {
  return { ok: false, reason, capNote };
}

/** The document checks of L8 and finding 10, before any row. */
async function admitDocument(
  share: ShareRecord,
  sender: ShareRosterMember,
  send: ShareSendAnnouncement,
): Promise<{ ok: true; adds: boolean } | Refused> {
  const held = findShareDocumentByName(share.localId, send.filename);
  if (held) {
    if (held.filename !== send.filename) {
      return { ok: false, reason: "name_taken" };
    }
    if (send.newDocument && held.addedByParticipantId !== sender.participantId) {
      return { ok: false, reason: "name_taken" };
    }
    return held.state === "on" ? { ok: true, adds: false } : { ok: false, reason: "document_off" };
  }
  if (!send.newDocument) {
    return { ok: false, reason: "document_unknown" };
  }
  const documents = listShareDocuments(share.localId);
  if (documents.length >= SHARE_MAX_DOCUMENTS) {
    return capRefusal("document_cap", `the share already holds ${SHARE_MAX_DOCUMENTS} documents, the most a share may`);
  }
  const bySender = documents.filter((doc) => doc.addedByParticipantId === sender.participantId).length;
  if (bySender >= SHARE_MEMBER_ADDED_DOCUMENTS_MAX) {
    return capRefusal(
      "document_cap",
      `this sender has added ${SHARE_MEMBER_ADDED_DOCUMENTS_MAX} documents to the share, the most one member may`,
    );
  }
  return { ok: true, adds: true };
}

async function admitBytes(
  share: ShareRecord,
  workspaceId: string,
  size: number,
  deps: ArrivalDeps,
): Promise<{ ok: true } | Refused> {
  if (shareIncomingBytes(share.localId) + size > SHARE_INCOMING_BYTES_PER_SHARE) {
    return capRefusal("too_large", "it would take the share's received files past 1 GiB");
  }
  const tenth = await deps.volumeTenth(workspaceId);
  const ceiling = Math.min(SHARE_INCOMING_BYTES_PER_INSTANCE, tenth ?? SHARE_INCOMING_BYTES_PER_INSTANCE);
  if (instanceIncomingBytes() + size > ceiling) {
    return capRefusal("too_large", "it would take this instance's received files past their limit");
  }
  return { ok: true };
}

/** The refusal the agent reads (finding 10): one silent entry naming the file, the cap and the sender. */
async function writeRefusalEntry(
  share: ShareRecord,
  sender: ShareRosterMember,
  send: DeclaredShareSend,
  capNote: string,
) {
  const sessionKey = share.localSessionKey;
  if (!sessionKey) {
    return;
  }
  const entry = composeShareAnnouncementEntry({
    event: "refused",
    shareLocalId: share.localId,
    shareId: share.shareId,
    shareName: share.name,
    sender,
    senderIsSelf: false,
    filename: send.filename,
    sendId: send.sendId,
    sha256: send.sha256,
    builtOnSha256: send.builtOnSha256,
    size: send.size,
    note: "",
    details: null,
    workspaceId: null,
    reason: capNote,
  });
  // Steered into the chat's running turn, or recorded when it is idle; never
  // the lane append, where the member route's answer waited behind that turn
  // (private-repo/1p/plans/shared-documents/details/build-log.md, "### live-fixes", Left). The member
  // route's per-key limit bounds how often this can land.
  const deps = shareFilesDeps();
  await deps
    .deliverPassive({ sessionKey, ...entry }, () => deps.reserveJoin(sessionKey, sender.keyId), {
      ...SHARE_MEMBER_INPUT,
      afterWrite: () => recordShareNoteTurnStart(sessionKey),
    })
    .catch(() => "skipped" as const);
}

/** The verdict a sender hears: taken up when the running turn takes a member's input now, or Always wakes the chat. */
function predictVerdict(share: ShareRecord, sender: ShareRosterMember): "taken_up" | "waiting" {
  const sessionKey = share.localSessionKey;
  if (!sessionKey) {
    return "waiting";
  }
  return shareFilesDeps().joinsRunningTurn(sessionKey, sender.keyId) ||
    (readShareAlways(sessionKey, share.localId, sender.keyId) && !shareFilesDeps().isHarnessChat(sessionKey))
    ? "taken_up"
    : "waiting";
}

/** A verified `announce { kind: "send" }`. */
export async function receiveShareSend(
  params: { share: ShareRecord; sender: ShareRosterMember; body: Record<string, unknown> },
  deps: ArrivalDeps = DEFAULT_ARRIVAL_DEPS,
): Promise<ShareSendAnnouncedAnswer> {
  const { share, sender } = params;
  const consumer = shareFilesConsumer();
  const parsed = parseShareSendAnnouncement(params.body, {
    allowLoopbackHttp: consumer?.shared()?.allowLoopbackHttp ?? false,
  });
  if (!parsed.ok) {
    if (parsed.declared) {
      await writeRefusalEntry(
        share,
        sender,
        parsed.declared,
        `it declares ${parsed.declared.size} bytes, more than the ${SHARE_DOCUMENT_MAX_BYTES / (1024 * 1024)} MiB a shared document may be`,
      );
    }
    return { ok: false, reason: parsed.reason };
  }
  const send = parsed.value;
  // Only the owner's join offer (`offerCurrentDocuments`) carries reason
  // "join", and it fires the joined chat's one wake (security code review
  // AG-2): a co-member claiming it would choose when that turn runs.
  if (send.reason === "join" && !sender.isOwner) {
    return { ok: false, reason: "bad_body" };
  }
  const answered = readAnnounceAnswer({
    shareLocalId: share.localId,
    senderParticipantId: sender.participantId,
    sendId: send.sendId,
    sha256: send.sha256,
    filename: send.filename,
  });
  if (answered) {
    return answered === "taken_up" || answered === "waiting"
      ? { ok: true, verdict: answered }
      : { ok: false, reason: answered };
  }
  const landing = resolveShareFilesLanding(share, sender.participantId, send.sendId);
  if (!consumer || !landing) {
    return { ok: false, reason: "busy" };
  }
  const documentCheck = await admitDocument(share, sender, send);
  if (!documentCheck.ok) {
    if (documentCheck.capNote) {
      await writeRefusalEntry(share, sender, send, documentCheck.capNote);
    }
    return { ok: false, reason: documentCheck.reason };
  }
  const bytesCheck = await admitBytes(share, landing.workspaceId, send.size, deps);
  if (!bytesCheck.ok) {
    await writeRefusalEntry(share, sender, send, bytesCheck.capNote ?? "too large");
    return { ok: false, reason: bytesCheck.reason };
  }
  if (openInboundSends(share.localId, sender.participantId) >= SHARE_INBOUND_SETS_PER_MEMBER) {
    return { ok: false, reason: "busy" };
  }
  const now = shareFilesDeps().now();
  const inserted = await insertReceivedSend({
    shareLocalId: share.localId,
    sendId: send.sendId,
    senderParticipantId: sender.participantId,
    filename: send.filename,
    note: send.note,
    details: send.details,
    sha256: send.sha256,
    builtOnSha256: send.builtOnSha256,
    size: send.size,
    mediaType: send.mediaType ?? null,
    reason: send.reason,
    // On the row before the transfer is accepted: the component starts its
    // fetch inside `accept`, and the share-files authority signs that fetch
    // only for a send it finds by this set id (`receivedSendBySet`). Written
    // after, the first fetch was refused `unauthorized` and the set failed for
    // good (the share-mesh e2e, the join send, after the second live journey).
    setId: send.offer.setId,
    state: "announced",
    now,
  });
  if (!inserted.ok) {
    return { ok: false, reason: "send_conflict" };
  }
  if (!inserted.inserted) {
    // Announced again while the first announcement is still being answered: nothing new.
    return { ok: true, verdict: predictVerdict(share, sender) };
  }
  if (documentCheck.adds) {
    const added = await insertMemberShareDocument(
      share.localId,
      {
        filename: send.filename,
        state: "on",
        workspaceId: landing.workspaceId,
        path: shareCopyPath(share.ownerKeyId, share.shareId, send.filename),
        addedByParticipantId: sender.participantId,
      },
      now,
    );
    if (!added.ok) {
      // A send that goes no further lets go of its set id, as a refused accept's does below.
      await updateShareSend(
        { shareLocalId: share.localId, senderParticipantId: sender.participantId, sendId: send.sendId },
        { state: "refused", stateReason: "name_taken", setId: null, announceAnswer: "name_taken" },
        now,
      );
      return { ok: false, reason: "name_taken" };
    }
  }
  const destination = encodeShareFilesDestination({
    shareLocalId: share.localId,
    participantId: sender.participantId,
    sendId: send.sendId,
    filename: send.filename,
    sha256: send.sha256,
    setId: send.offer.setId,
  });
  const accepted = await serialised(() =>
    consumer.acceptSend({ share, senderParticipantId: sender.participantId, offer: send.offer, destination }),
  ).catch(() => ({ ok: false as const, reason: "unavailable" as const }));
  const key = { shareLocalId: share.localId, senderParticipantId: sender.participantId, sendId: send.sendId };
  if (!accepted.ok) {
    // The set id goes with the refusal: a second announcement of a set this
    // side holds, under another send id, is refused here, and kept it would
    // answer for that set in place of the send it belongs to (the Opus review
    // of the live fixes, R4).
    await updateShareSend(
      key,
      { state: "failed", stateReason: accepted.reason, setId: null, announceAnswer: "invalid_offer" },
      now,
    );
    log.info(`evt=share-send-not-accepted share=${share.shareId} reason=${accepted.reason}`);
    return { ok: false, reason: "invalid_offer" };
  }
  const verdict = predictVerdict(share, sender);
  await updateShareSend(key, { state: "fetching", setId: accepted.setId, announceAnswer: verdict }, now);
  if (share.localSessionKey) {
    // The latest causal chain to reach this chat, which a send this chat's agent makes in answer advances (L10).
    await writeShareChatChain(share.localSessionKey, send.chain, now);
  }
  shareFilesDeps().emitChanged({
    shareId: share.shareId,
    ...(share.localSessionKey ? { sessionKey: share.localSessionKey } : {}),
  });
  return { ok: true, verdict };
}
