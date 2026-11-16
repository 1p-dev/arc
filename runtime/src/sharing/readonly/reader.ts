/**
 * What a person's own page asks of a read-only copy beyond making it: for a
 * copy open only to people signed in to this instance, the one-time way in
 * (`signin.ts`).
 */

import { shareLinkDigest } from "../link.js";
import { mintReadonlySigninCode } from "./signin.js";
import { findReadonlyCopyByDigest } from "./store.js";
import { READONLY_ROUTE_PREFIX } from "./types.js";

/**
 * The path a signed-in person's browser goes to for a copy open only to people
 * signed in to this instance, with a one-time code; null for any other token
 * (unknown, rotated, ended, expired, or a copy open to anyone).
 */
export function readonlySigninPath(token: string, now: number): string | null {
  const digest = shareLinkDigest(token);
  const copy = digest ? findReadonlyCopyByDigest(digest) : null;
  if (!copy || copy.state !== "active" || copy.access !== "signed_in") {
    return null;
  }
  if (copy.expiresAt !== null && copy.expiresAt <= now) {
    return null;
  }
  const code = mintReadonlySigninCode(copy, now);
  return `${READONLY_ROUTE_PREFIX}/${token}/signin?code=${code}`;
}
