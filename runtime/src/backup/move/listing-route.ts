/**
 * `GET /__jobs__/backup-move/<exportId>`: the old instance's signed listing.
 *
 * The transfer component delivers files and never offers, so the offers of a
 * move travel here: the offers made so far (one per part, plus the
 * prepared-set manifest once complete), the backup's summary and the first
 * part's `age` header. The first call claims the code for the caller. Every
 * refusal is a typed token (`MoveRefusal`) the new instance words for the
 * person; nothing else about this instance is said. `source.ts` decides.
 *
 * Registered with `auth: "plugin"`: the move's signature, not an operator
 * token, is the credential.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { MOVE_LISTING_ROUTE_PREFIX } from "../full-contracts.js";
import { backupMove, type BackupMove } from "./consumer.js";

/** The route's registration path: the listing prefix without its trailing slash. */
export const BACKUP_MOVE_LISTING_ROUTE_PATH = MOVE_LISTING_ROUTE_PREFIX.slice(0, -1);

const EXPORT_ID = /^[0-9a-z]{1,64}$/i;

function answer(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** The handler for one move; production's is `backupMoveListingHttpHandler`, a test's is its own instance's. */
export function createBackupMoveListingHttpHandler(
  resolve: () => BackupMove,
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  return (req, res) => handleListing(resolve, req, res);
}

export const backupMoveListingHttpHandler = createBackupMoveListingHttpHandler(backupMove);

async function handleListing(resolve: () => BackupMove, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const path = (req.url ?? "/").split("?")[0] ?? "/";
  if (!path.startsWith(MOVE_LISTING_ROUTE_PREFIX)) {
    return false;
  }
  const exportId = path.slice(MOVE_LISTING_ROUTE_PREFIX.length);
  if (!EXPORT_ID.test(exportId)) {
    answer(res, 404, { error: "invalid_code" });
    return true;
  }
  if (req.method !== "GET") {
    answer(res, 405, { error: "method_not_allowed" });
    return true;
  }
  try {
    const result = await resolve().source.listing(req, exportId);
    answer(res, result.status, result.body);
  } catch {
    answer(res, 503, { error: "unavailable" });
  }
  return true;
}
