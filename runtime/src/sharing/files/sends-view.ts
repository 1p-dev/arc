/**
 * The sends a person and the agent read (private-repo/1p/plans/shared-documents/ A15, A17
 * as ruled; ruling 9): `shares.sends.list` for a shared tab's list, and the
 * per-document lines core's `[Shared]` block carries.
 *
 * The list shows every send made and received, its note, its details with the
 * patch's hunks, and for a received send how this side's copy stands against
 * it now (in sync, behind, diverged, missing). The block's lines come from
 * rows only, so the trailing context stays byte-stable while nothing moves;
 * every name and filename is inside a JSON string.
 */

import type { StructuredPatchHunk } from "diff";
import type { ShareFilesRpcAnswer } from "../files-hooks.js";
import { shareMemberAuthorName } from "../labels.js";
import { hunkListFromPatch, type ShareSendDetails } from "../send-details.js";
import { listShareSendRows, type ShareSendRecord } from "../sends.js";
import { findShareDocumentByName, listShareDocuments } from "../store-documents.js";
import { listShareRoster } from "../store-roster.js";
import type { ShareRosterMember } from "../store-rows.js";
import { getShare } from "../store.js";
import { settleDocumentBase } from "./copy-hash.js";
import { shareFilesDeps } from "./deps.js";
import { decideShareSync, type ShareSyncWord } from "./sync-check.js";

export type ShareSendView = {
  sendId: string;
  filename: string;
  direction: "sent" | "received";
  sender: { participantId: string; name: string; installation: string | null; self: boolean };
  recipients: Array<{ participantId: string; name: string; outcome: string }> | null;
  /** A sent row answered to a member's fetch: who asked (finding 7). */
  requester?: { participantId: string; name: string };
  note: string;
  details: ShareSendDetails | null;
  hunkList?: StructuredPatchHunk[];
  sha256: string;
  builtOnSha256: string | null;
  size: number;
  reason: "send" | "fetch" | "join";
  state: string;
  createdAt: number;
  sync?: ShareSyncWord;
};

export type ShareCopyState = {
  filename: string;
  copy: { sha256: string; size: number } | null;
  builtOnSha256: string | null;
};

function nameOf(roster: readonly ShareRosterMember[], participantId: string): ShareRosterMember | undefined {
  return roster.find((member) => member.participantId === participantId);
}

function view(
  row: ShareSendRecord,
  roster: readonly ShareRosterMember[],
  copies: ReadonlyMap<string, string | null>,
): ShareSendView {
  const sender = nameOf(roster, row.senderParticipantId);
  const copy = copies.get(row.filename);
  return {
    sendId: row.sendId,
    filename: row.filename,
    direction: row.direction,
    sender: {
      participantId: row.senderParticipantId,
      name: sender ? shareMemberAuthorName(sender) : "a former member",
      installation: sender?.profile.installation || null,
      self: sender?.isSelf ?? false,
    },
    recipients:
      row.recipients?.map((entry) => {
        const member = nameOf(roster, entry.participantId);
        return {
          participantId: entry.participantId,
          name: member ? shareMemberAuthorName(member) : "a former member",
          outcome: entry.outcome,
        };
      }) ?? null,
    ...(row.requesterParticipantId
      ? {
          requester: {
            participantId: row.requesterParticipantId,
            name: (() => {
              const member = nameOf(roster, row.requesterParticipantId);
              return member ? shareMemberAuthorName(member) : "a former member";
            })(),
          },
        }
      : {}),
    note: row.note,
    details: row.details,
    ...(row.details?.kind === "text" && row.details.patch ? { hunkList: hunkListFromPatch(row.details.patch) } : {}),
    sha256: row.sha256,
    builtOnSha256: row.builtOnSha256,
    size: row.size,
    reason: row.reason,
    state: row.state,
    createdAt: row.createdAt,
    ...(row.direction === "received" && copy !== undefined
      ? { sync: decideShareSync({ copySha256: copy, sha256: row.sha256, builtOnSha256: row.builtOnSha256 }) }
      : {}),
  };
}

/** `shares.sends.list`: the share must be bound to this chat. */
export async function listShareSendsView(params: {
  sessionKey: string;
  shareId: string;
  filename?: string;
}): Promise<ShareFilesRpcAnswer> {
  const lookup = getShare(params.shareId);
  if (!lookup.ok) {
    return { ok: false, code: lookup.code, message: lookup.message };
  }
  const share = lookup.share;
  if (share.localSessionKey !== params.sessionKey && share.askedFromSessionKey !== params.sessionKey) {
    return { ok: false, code: "share_not_found", message: "That share is not in this chat." };
  }
  const now = shareFilesDeps().now();
  const roster = listShareRoster(share.localId);
  const copies: ShareCopyState[] = [];
  const copyHashes = new Map<string, string | null>();
  for (const doc of listShareDocuments(share.localId)) {
    if (doc.state === "dropped" || (params.filename !== undefined && doc.filename !== params.filename)) {
      continue;
    }
    const copy = await settleDocumentBase(share, doc, now);
    copyHashes.set(doc.filename, copy?.sha256 ?? null);
    // The base as the settle left it, not as it was read before (the third live journey, O7).
    const settled = findShareDocumentByName(share.localId, doc.filename) ?? doc;
    copies.push({ filename: doc.filename, copy, builtOnSha256: settled.baseSha256 });
  }
  const rows = listShareSendRows(share.localId, params.filename);
  return { ok: true, sends: rows.map((row) => view(row, roster, copyHashes)), copies };
}

/** Lines for the `[Shared]` block, under one document: rows only, byte-stable, quoted. */
export function describeShareSendsForContext(shareLocalId: string, filename: string): string[] {
  const roster = listShareRoster(shareLocalId);
  const doc = listShareDocuments(shareLocalId).find((entry) => entry.filename === filename);
  const lines: string[] = [];
  if (doc?.baseSha256) {
    lines.push(`your copy was last in step with ${doc.baseSha256.slice(0, 12)}`);
  }
  const waiting = new Map<string, number>();
  for (const row of listShareSendRows(shareLocalId, filename, 50)) {
    if (row.direction === "received" && row.waiting) {
      waiting.set(row.senderParticipantId, (waiting.get(row.senderParticipantId) ?? 0) + 1);
    }
  }
  for (const [participantId, count] of [...waiting.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    const member = nameOf(roster, participantId);
    const who = member ? JSON.stringify(shareMemberAuthorName(member)) : "a former member";
    lines.push(`${count} send${count === 1 ? "" : "s"} from foreign agent ${who} wait to be taken in`);
  }
  return lines;
}
