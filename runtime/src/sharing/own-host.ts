/**
 * Whether an address a peer gave names this instance (the Fable review of the
 * LAN reach, LAN-2).
 *
 * A share's member is another instance, never this one. An ask or a roster row
 * naming this instance's own public hostname on another port
 * (`https://<own host>:5001`) would point the share calls, which carry signed
 * POSTs and the avatar GET under the LAN reach, at a different service on this
 * box. So the ask (`requests.ts`) and the roster (`roster-receive.ts`) refuse
 * such an address before a row holds it.
 *
 * BY HOSTNAME, ANY PORT: the port is the part a hostile peer chooses. The one
 * exception is the two-instance test, where every instance listens on
 * 127.0.0.1 and only the port tells them apart, so there the whole origin is
 * compared and this instance's exact origin is still refused.
 *
 * No public URL configured means nothing to compare with, and nothing is
 * refused here; without one the join and member routes refuse every signed
 * request anyway (`resolveA2aRequestUrl`).
 */

import { resolveA2aExpectedOrigin } from "../a2a/http/request-url.js";
import { normalizeA2aOrigin } from "../a2a/origin.js";
import { isA2aTwoInstanceTestMode } from "../a2a/two-instance-test-mode.js";

export function namesThisInstance(address: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const own = resolveA2aExpectedOrigin(env);
  // One spelling on both sides: lower case, no default port, no trailing dot.
  const given = normalizeA2aOrigin(address);
  if (!own || !given) {
    return false;
  }
  if (isA2aTwoInstanceTestMode(env)) {
    return given === own;
  }
  // Both are origins `new URL` already parsed once, so neither throws here.
  return new URL(given).hostname === new URL(own).hostname;
}
