/**
 * The `share` tool's `list` (private-repo/1p/plans/shared-documents/ PLAN.md "the sync
 * check", L7): this chat's shares as the dialog sees them, and per document
 * where this side's copy stands: its hash, the hash it was last in step with,
 * and the newest send each member made of it with whether the copy equals it.
 * Asking moves a document's base when the copy now equals a received send.
 * Every member is a foreign agent; their names are data. A chat another
 * installation started also lists its invites (the chat kind), whose ids
 * `rotate` and `end` take; never a link. So does a read-only copy of the chat.
 */

import { settleDocumentBase } from "../../../sharing/files/copy-hash.js";
import { latestArrivedFrom } from "../../../sharing/files/sends-queries.js";
import { readShareChatWakeState } from "../../../sharing/files/wake-state.js";
import { shareMemberAuthorName } from "../../../sharing/labels.js";
import { readonlyShareView } from "../../../sharing/readonly/arm.js";
import { listReadonlyCopiesForSession } from "../../../sharing/readonly/store.js";
import { listShareDocuments } from "../../../sharing/store-documents.js";
import { listShareRoster } from "../../../sharing/store-roster.js";
import { listShares } from "../../../sharing/store.js";
import { shareView } from "../../../sharing/views.js";
import { sharesOfChat } from "./context.js";
import { shareDone } from "./results.js";

export async function shareList(sessionKey: string) {
  const now = Date.now();
  const shares = [];
  for (const share of sharesOfChat(sessionKey)) {
    const others = listShareRoster(share.localId).filter((member) => !member.isSelf);
    const documents = [];
    for (const doc of listShareDocuments(share.localId)) {
      if (doc.state === "dropped") {
        continue;
      }
      const copy = doc.path ? await settleDocumentBase(share, doc, now) : null;
      documents.push({
        filename: doc.filename,
        state: doc.state,
        yourCopy: doc.path,
        copySha256: copy?.sha256 ?? null,
        builtOnSha256: doc.baseSha256,
        latestFromEachMember: others.flatMap((member) => {
          const send = latestArrivedFrom(share.localId, member.participantId, doc.filename);
          return send
            ? [
                {
                  foreignAgent: shareMemberAuthorName(member),
                  sendId: send.sendId,
                  sha256: send.sha256,
                  incomingPath: send.incomingPath,
                  waiting: send.waiting,
                  yourCopyEqualsIt: copy?.sha256 === send.sha256,
                },
              ]
            : [];
        }),
      });
    }
    shares.push({ ...shareView(share, now), documents });
  }
  const invites = listShares({ kind: "chat" })
    .filter((share) => share.role === "owner" && share.localSessionKey === sessionKey)
    .map((share) => shareView(share, now));
  // This chat's read-only copies, by id, views and when each was taken: never a link.
  const readonlyCopies = listReadonlyCopiesForSession(sessionKey).map((copy) => readonlyShareView(copy, now));
  return shareDone({
    shares,
    ...(invites.length > 0 ? { invites } : {}),
    ...(readonlyCopies.length > 0 ? { readonlyCopies } : {}),
    wake: readShareChatWakeState(sessionKey, now),
  });
}
