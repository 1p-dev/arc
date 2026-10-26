/**
 * The answer an ask gets when there is no real request to give it (finding
 * 23): a request id and a share id derived from the link secret over the
 * asker's key and the token's digest, so the same probe gets the same ids on
 * every repeat, after any number of other probes and after a restart, with no
 * table to fill or evict. Uuid-shaped, version 4 bits set, so they read as the
 * ids a real ask returns.
 */

import { createHmac } from "node:crypto";
import { ensureShareLinkSecret } from "../link.js";

function uuidFrom(digest: Buffer): string {
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function shareAskDecoy(
  params: { keyId: string; tokenDigest: string },
  secret: Buffer | null = ensureShareLinkSecret(),
): { requestId: string; shareId: string } | null {
  if (!secret) {
    return null;
  }
  const derive = (label: string) =>
    uuidFrom(createHmac("sha256", secret).update(`ask-decoy:${label}:${params.keyId}:${params.tokenDigest}`).digest());
  return { requestId: derive("request"), shareId: derive("share") };
}
