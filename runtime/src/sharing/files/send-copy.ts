/**
 * Reading this side's own copy for a send, and the bytes a send was built on
 * (private-repo/1p/plans/shared-documents/ D15, D17, D19; lanes/files-and-wake.md L4, L14;
 * finding 7).
 *
 * A copy is read the way a document was admitted: `admitShareDocument` (core's
 * one eligibility check, which refuses a link, a hard link, a protected or
 * crossed-content path and anything past 64 MiB), then opened through A2A's
 * safe source open as the share chat's own agent, which refuses a symlinked
 * copy and asks the agent file policy about the file actually opened. What it
 * reads goes straight into the outbox; a live copy is never offered.
 */

import { createHash } from "node:crypto";
import { encodeA2aTransferSourceRef, openA2aTransferSource } from "../../a2a/files/transfer-storage.js";
import { openFileWithinRoot } from "../../infra/fs-safe.js";
import { requireWorkspaceFileAccess } from "../../workspaces/access.js";
import { getAgentWorkspaceIdSync } from "../../workspaces/manager.js";
import { admitShareDocument } from "../documents.js";
import { readOutboxSnapshot, snapshotForSend } from "../outbox.js";
import { sendTag } from "../paths.js";
import { SHARE_DIFF_MAX_SIDE_BYTES } from "../send-details.js";
import { getShareSend } from "../sends.js";
import type { ShareRecord } from "../store-rows.js";
import type { ShareRefusal } from "../types.js";
import { findLandedSendWithHash, findSendWithHash } from "./sends-queries.js";

export type ShareCopyPlace = { workspaceId: string; path: string };

export type SnapshotTaken = { sendId: string; sendTag: string; sha256: string; size: number };

/** The send tag of one of this side's own sends: its outbox folder. */
export function ownSendTag(share: ShareRecord, sendId: string): string {
  return sendTag(share.ownerKeyId, share.shareId, share.selfParticipantId ?? "", sendId);
}

/** Admit the copy, open it safely as the chat's agent, and snapshot it into the outbox. */
export async function snapshotOwnCopy(params: {
  share: ShareRecord;
  sessionKey: string;
  copy: ShareCopyPlace;
  sendId: string;
}): Promise<({ ok: true } & SnapshotTaken) | ShareRefusal> {
  const caller = { agentId: params.share.agentId, sessionKey: params.sessionKey };
  const admitted = await admitShareDocument({ ...params.copy, caller });
  if (!admitted.ok) {
    return admitted;
  }
  const source = await openA2aTransferSource(
    encodeA2aTransferSourceRef({
      workspaceId: params.copy.workspaceId,
      path: params.copy.path,
      actorAgentId: params.share.agentId,
      sessionKey: params.sessionKey,
    }),
  );
  if (!("handle" in source)) {
    return { ok: false, code: "not_a_file", message: "Your copy could not be opened as a plain file." };
  }
  const tag = ownSendTag(params.share, params.sendId);
  try {
    const taken = await snapshotForSend({ source: source.handle, sendTag: tag });
    if (!taken.ok) {
      return taken.reason === "too_large"
        ? { ok: false, code: "too_large", message: "A shared document is at most 64 MiB." }
        : { ok: false, code: "not_built", message: "The send could not be prepared on this instance." };
    }
    return { ok: true, sendId: params.sendId, sendTag: tag, sha256: taken.sha256, size: taken.size };
  } finally {
    await source.handle.close().catch(() => {});
  }
}

/** A workspace file's bytes for a diff, read safely and only when small enough to diff. */
async function readWorkspaceBytes(params: {
  share: ShareRecord;
  sessionKey: string;
  place: ShareCopyPlace;
}): Promise<Buffer | null> {
  try {
    const access = await requireWorkspaceFileAccess(
      params.place.workspaceId,
      undefined,
      params.place.path,
      { agentId: params.share.agentId, sessionKey: params.sessionKey },
      "use",
    );
    const opened = await openFileWithinRoot({
      rootDir: access.workspace.localPath,
      relativePath: params.place.path,
      rejectHardlinks: true,
    });
    try {
      return opened.stat.size > SHARE_DIFF_MAX_SIDE_BYTES ? null : await opened.handle.readFile();
    } finally {
      await opened.handle.close().catch(() => {});
    }
  } catch {
    // A missing, linked or unreadable base is a diff not shipped, never a failed send.
    return null;
  }
}

/**
 * The bytes a send was built on, when this side holds them (L14): a landed
 * incoming file of that hash, or a live outbox snapshot of a send of that hash
 * this side made. `null` built on nothing; `"unavailable"` known but not here.
 * Every base is re-hashed by the reader that diffs it, never trusted by name.
 */
export async function builtOnBytes(params: {
  share: ShareRecord;
  sessionKey: string;
  filename: string;
  builtOnSha256: string | null;
}): Promise<Uint8Array | null | "unavailable"> {
  if (params.builtOnSha256 === null) {
    return null;
  }
  const landed = findLandedSendWithHash(params.share.localId, params.filename, params.builtOnSha256);
  // Sends land in the share chat's own agent's workspace, whatever workspace the copy is in.
  const landingWorkspaceId = getAgentWorkspaceIdSync(params.share.agentId);
  if (landed?.incomingPath && landingWorkspaceId) {
    const bytes = withHash(
      await readWorkspaceBytes({
        share: params.share,
        sessionKey: params.sessionKey,
        place: { workspaceId: landingWorkspaceId, path: landed.incomingPath },
      }),
      params.builtOnSha256,
    );
    if (bytes) {
      return bytes;
    }
  }
  const own = findSendWithHash(params.share.localId, params.filename, params.builtOnSha256);
  if (own && own.direction === "sent" && params.share.selfParticipantId) {
    const sent = getShareSend(params.share.localId, params.share.selfParticipantId, own.sendId);
    if (sent) {
      const bytes = withHash(
        await readOutboxSnapshot(ownSendTag(params.share, sent.sendId), SHARE_DIFF_MAX_SIDE_BYTES),
        params.builtOnSha256,
      );
      if (bytes) {
        return bytes;
      }
    }
  }
  return "unavailable";
}

/**
 * The bytes only while they are still the hash they are named by (code review
 * FB-A4): a landed file is an ordinary workspace file the agent can edit in
 * place, and a patch shipped or shown against edited bytes would not be the
 * change between the two hashes it names.
 */
function withHash(bytes: Buffer | null, sha256: string): Buffer | null {
  return bytes && createHash("sha256").update(bytes).digest("hex") === sha256 ? bytes : null;
}

/** A workspace file this side derived the place of, for a diff the receiver computes (L14), only while it has `sha256`. */
export async function readPlaceForDiff(params: {
  share: ShareRecord;
  sessionKey: string;
  place: ShareCopyPlace;
  sha256: string;
}): Promise<Buffer | null> {
  return withHash(await readWorkspaceBytes(params), params.sha256);
}
