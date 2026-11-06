/**
 * The owner facts a public link's or a chat invite's share row carries: this
 * instance's A2A key and its public address (private-repo/1p/plans/shared-documents/ D13).
 * Both kinds are owner-only, so the owner is always this instance; the row
 * needs the facts because every share row names its owner (finding 1).
 */

import { loadA2aInstanceIdentity } from "../identity.js";

export type A2aShareOwner = { ownerKeyId: string; ownerPublicKey: string; ownerAddress: string };

/** This instance as a share's owner, at `origin`; a refusal when its identity cannot be read. */
export function readA2aShareOwner(origin: string): { ok: true; owner: A2aShareOwner } | { ok: false; detail: string } {
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    return { ok: false, detail: identity.detail };
  }
  return {
    ok: true,
    owner: {
      ownerKeyId: identity.identity.keyId,
      ownerPublicKey: identity.identity.publicKey,
      ownerAddress: origin,
    },
  };
}
