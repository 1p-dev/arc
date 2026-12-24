/**
 * Who sent a member request, proved against the roster this instance holds
 * for that share (D3, security review findings 1 and 2, A2).
 *
 * Roster members are not paired peers: their keys live in `share_roster`, per
 * share. The identity, origin, signature and nonce steps are the A2A ones
 * (`a2a/signed-request-auth.ts`), with a key lookup that answers only for the
 * rows carrying this wire id, and only a key whose derived id IS the
 * signature's keyid (`key_mismatch` otherwise, finding 2). The signer's key
 * then picks the one row it belongs to (finding 1). Every way of not being on
 * the roster (unknown key, unknown share, removed member, a share this side
 * left or is still asking to join) answers the same 401 `not_on_roster`; only
 * after identity is proved do the state refusals speak.
 */

import { authenticateA2aSignedRequest } from "../a2a/signed-request-auth.js";
import { deriveA2aPeerKeyId } from "../a2a/store/peers.js";
import { shareStateAt } from "./decide.js";
import { findShareRosterMemberByKey } from "./store-roster.js";
import type { ShareRecord, ShareRosterMember } from "./store-rows.js";
import { listSharesByWireId, resolveShareForSigner } from "./store.js";
import type { ShareMemberVerb, ShareWireRefusal } from "./types.js";

export type ShareMemberRequest = {
  shareId: string;
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string | Uint8Array;
  expectedOrigin: string;
  now?: () => number;
};

export type ShareMemberAuthorization =
  | {
      ok: true;
      share: ShareRecord;
      /** The roster member who signed; null only for the owner's roster to a joiner still in `asked`. */
      sender: ShareRosterMember | null;
      signature: { keyId: string; nonce: string; createdAtMs: number };
    }
  | { ok: false; reason: ShareWireRefusal; status: 401 | 403 | 503 };

const SIGNATURE_REASONS: Partial<Record<string, ShareWireRefusal>> = {
  wrong_origin: "wrong_origin",
  identity_unavailable: "identity_unavailable",
};

function sameKey(publicKey: string, keyId: string): boolean {
  try {
    return deriveA2aPeerKeyId(publicKey) === keyId;
  } catch {
    return false;
  }
}

/** The public key a key id has on any row carrying this wire id, for the verb. */
function lookupForShare(shareId: string, verb: ShareMemberVerb | null, onMismatch: () => void) {
  return (keyId: string): string | null => {
    for (const share of listSharesByWireId(shareId)) {
      const candidates: string[] = [];
      const member = findShareRosterMemberByKey(share.localId, keyId);
      if (member && !member.isSelf) {
        candidates.push(member.publicKey);
      }
      if ((verb === "roster" || verb === null) && share.role === "member" && share.ownerKeyId === keyId) {
        candidates.push(share.ownerPublicKey);
      }
      for (const publicKey of candidates) {
        if (sameKey(publicKey, keyId)) {
          return publicKey;
        }
        onMismatch();
      }
    }
    return null;
  };
}

function notOnRoster(): ShareMemberAuthorization {
  return { ok: false, reason: "not_on_roster", status: 401 };
}

async function authorize(request: ShareMemberRequest, verb: ShareMemberVerb | null): Promise<ShareMemberAuthorization> {
  let mismatch = false;
  const verified = await authenticateA2aSignedRequest({
    method: request.method,
    url: request.url,
    headers: request.headers,
    body: request.body,
    expectedOrigin: request.expectedOrigin,
    now: request.now,
    lookupPublicKey: lookupForShare(request.shareId, verb, () => {
      mismatch = true;
    }),
  });
  if (!verified.ok) {
    if (verified.reason === "unknown_peer") {
      return mismatch ? { ok: false, reason: "key_mismatch", status: 401 } : notOnRoster();
    }
    const mapped = SIGNATURE_REASONS[verified.reason] ?? "bad_signature";
    return { ok: false, reason: mapped, status: verified.status };
  }
  const keyId = verified.signature.keyId;
  if (keyId === verified.identity.keyId) {
    return { ok: false, reason: "self_peer", status: 403 };
  }
  const resolved = resolveShareForSigner({ shareId: request.shareId, signerKeyId: keyId, verb: verb ?? "roster" });
  if (!resolved) {
    return notOnRoster();
  }
  const { share, sender } = resolved;
  // A share this side left, was removed from or refused: the same answer as a stranger.
  if (share.state === "left" || share.state === "removed" || share.state === "refused") {
    return notOnRoster();
  }
  // A member's requests need an active membership. While this side asks to join, a roster it still holds names nobody:
  // only the owner's roster is let in, which is what answers the ask.
  if (share.role === "member" && share.state === "asked" && !(verb === "roster" && share.ownerKeyId === keyId)) {
    return notOnRoster();
  }
  const state = shareStateAt(share, request.now?.() ?? Date.now());
  if (state === "ended") {
    return { ok: false, reason: "share_ended", status: 403 };
  }
  if (state === "expired") {
    return { ok: false, reason: "share_expired", status: 403 };
  }
  return { ok: true, share, sender, signature: verified.signature };
}

/** The member route's gate for one verb. */
export async function authorizeShareMemberRequest(
  request: ShareMemberRequest & { verb: ShareMemberVerb },
): Promise<ShareMemberAuthorization> {
  const result = await authorize(request, request.verb);
  if (!result.ok) {
    return result;
  }
  // A leave goes to the owner only.
  if (request.verb === "leave" && result.share.role !== "owner") {
    return { ok: false, reason: "not_owner", status: 403 };
  }
  // Only the owner writes a roster to a member; on the owner's row a roster verb is a member's pull.
  if (request.verb !== "roster" && result.sender === null) {
    return notOnRoster();
  }
  return result;
}

/**
 * Any key on the share's roster, the owner's included, for the instance
 * transfer GETs of a share's sets (A2): files-and-wake's transfer port calls
 * this as its `verifyRequest`.
 */
export async function verifyShareMemberSignature(request: ShareMemberRequest): Promise<ShareMemberAuthorization> {
  const result = await authorize(request, null);
  if (!result.ok) {
    return result;
  }
  return result.sender === null && result.share.role === "member"
    ? // The owner of a share this side is a member of is on its roster; an owner key
      // matched only through the row means the roster is not held yet.
      notOnRoster()
    : result;
}
