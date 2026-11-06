/**
 * A pending `share ask`'s link, held beside the request rather than on it
 * (private-repo/1p/plans/shared-documents/ L12; security review finding 29).
 *
 * The permission record and `permission.request.list` carry only the link's
 * host and digest, so no admin-scoped client and no transcript entry reads a
 * token. The `share` tool holds the link here when it raises the card, and the
 * `share` arm of `host.apply` takes it back, checking its digest against the
 * change, only on approval. A link not taken by the end of the request's
 * window is dropped. A leaf both import: the tool may not import `host.ts`.
 */

import { createHash } from "node:crypto";
import { PERMISSION_REQUEST_WINDOW_MS } from "../canon/permission-requests.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type Held = { link: string; expiresAtMs: number };

/** On `globalThis`, like the requests themselves: the plugin loader may evaluate this module twice. */
const held = resolveGlobalSingleton<Map<string, Held>>(Symbol.for("player-one.share-ask-links"), () => new Map());

/** The digest a change carries in place of a link. */
export function shareAskLinkDigest(link: string): string {
  return createHash("sha256").update(link).digest("hex");
}

function sweep(now: number): void {
  for (const [requestId, entry] of held) {
    if (entry.expiresAtMs <= now) {
      held.delete(requestId);
    }
  }
}

export function holdShareAskLink(requestId: string, link: string, now: number = Date.now()): void {
  sweep(now);
  held.set(requestId, { link, expiresAtMs: now + PERMISSION_REQUEST_WINDOW_MS });
}

/** The held link for an approved ask, once; null when it expired, was taken or never held. */
export function takeShareAskLink(requestId: string, now: number = Date.now()): string | null {
  sweep(now);
  const entry = held.get(requestId);
  held.delete(requestId);
  return entry?.link ?? null;
}

/** For a test: forget every held link. */
export function resetShareAskLinksForTests(): void {
  held.clear();
}
