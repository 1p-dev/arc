/**
 * Where a share's bytes come from and where they land (private-repo/1p/shared-
 * documents D2, D4 as amended, D15; lanes/files-and-wake.md L4, L5; findings
 * 4 and 31): the local-resource ports of the `share-files` consumer.
 *
 * A source is always an outbox snapshot, by its send tag; a live copy is never
 * offered. A landing is always the share chat's own agent's workspace under
 * `shared/<shareTag>/incoming/<memberTag>/<sendTag>/`, resolved afresh from this
 * side's rows on every call, and written through the workspace's own guarded
 * commit (A2A's, factored into `a2a/files/transfer-storage.ts`).
 *
 * The announcement binds the name and the hash. `findExisting` answers only for
 * a manifest path equal to the announced filename and a hash equal to the
 * announced hash (finding 31), and `publish` refuses a temp file whose name or
 * SHA-256 is not the announced one, so a member's self-consistent manifest
 * can never land anything the announcement did not name.
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  admitTransferStorageAt,
  findExistingTransferFileAt,
  publishTransferFileAt,
  type TransferLandingTarget,
} from "../../a2a/files/transfer-storage.js";
import type { TransferRefusal, TransferReservation, TransferSource } from "../../instance-transfer/index.js";
import { openOutboxSnapshot } from "../outbox.js";
import { getShareByLocalId } from "../store.js";
import {
  decodeShareFilesDestination,
  decodeShareFilesSourceRef,
  resolveShareFilesLanding,
  type ShareFilesDestination,
} from "./destination.js";

/** The tool name the structural write guard is asked under. */
export const SHARE_FILES_RECEIVE_TOOL = "share_files_receive";

const refuse = (reason: TransferRefusal["reason"]): TransferRefusal => ({ ok: false, reason });

/** A destination handle, decoded and resolved to this side's landing now; null is `destination_unavailable`. */
export function shareFilesTarget(
  handle: string,
): { destination: ShareFilesDestination; target: TransferLandingTarget } | null {
  const destination = decodeShareFilesDestination(handle);
  if (!destination) {
    return null;
  }
  const share = getShareByLocalId(destination.shareLocalId);
  if (!share) {
    return null;
  }
  const target = resolveShareFilesLanding(share, destination.participantId, destination.sendId);
  return target ? { destination, target } : null;
}

/** `openSource`: the outbox snapshot a send tag names, never a live copy (D15). */
export async function openShareFilesSource(sourceRef: string): Promise<TransferSource | TransferRefusal> {
  const ref = decodeShareFilesSourceRef(sourceRef);
  if (!ref) {
    return refuse("content_missing");
  }
  const opened = await openOutboxSnapshot(ref.sendTag);
  return opened ? { handle: opened.handle } : refuse("content_missing");
}

export async function admitShareFilesStorage(
  bytes: number,
  handle: string,
): Promise<TransferReservation | TransferRefusal> {
  const landing = shareFilesTarget(handle);
  return landing ? await admitTransferStorageAt(bytes, landing.target) : refuse("destination_unavailable");
}

/** `findExisting`, bound to the announcement's filename and hash (finding 31). */
export async function findExistingShareFile(p: {
  destination: string;
  relativePath: string;
  sha256: string;
  length: number;
}): Promise<{ publishedRef: string } | null> {
  const landing = shareFilesTarget(p.destination);
  if (!landing || p.relativePath !== landing.destination.filename || p.sha256 !== landing.destination.sha256) {
    return null;
  }
  return await findExistingTransferFileAt(landing.target, p);
}

async function sha256OfFile(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

/** `publish`: only the announced name, only the announced bytes. */
export async function publishShareFile(p: {
  tempPath: string;
  relativePath: string;
  destination: string;
}): Promise<{ publishedRef: string } | TransferRefusal> {
  const landing = shareFilesTarget(p.destination);
  if (!landing) {
    return refuse("destination_unavailable");
  }
  if (p.relativePath !== landing.destination.filename) {
    return refuse("unsafe_path");
  }
  let digest: string;
  try {
    digest = await sha256OfFile(p.tempPath);
  } catch {
    return refuse("unavailable");
  }
  if (digest !== landing.destination.sha256) {
    return refuse("hash_mismatch");
  }
  return await publishTransferFileAt(
    landing.target,
    { tempPath: p.tempPath, relativePath: p.relativePath },
    { toolName: SHARE_FILES_RECEIVE_TOOL },
  );
}
