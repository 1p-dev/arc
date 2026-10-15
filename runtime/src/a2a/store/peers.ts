/**
 * Peer rows: one authenticated instance, identified by its Ed25519 key.
 *
 * The key IS the identity, so the key id is derived here rather than accepted
 * from a caller, and a different key is a different peer with its own row --
 * that is what makes an unapproved rotation fail closed instead of inheriting
 * the old peer's grants. `is_self` marks this instance's own row, which is
 * what lets an export grant name a publication we host and what lets the
 * authorize path recognise and refuse a request signed by our own key.
 */

import crypto from "node:crypto";
// The one Ed25519 fingerprint derivation in this runtime. Named for devices
// because devices got here first; the derivation is the key's, not the
// device's, and a private copy here would be a second spelling of one id.
import { deriveDeviceIdFromPublicKey } from "../../infra/device-identity.js";
import { runPlayerOneDbWrite } from "../../player-one-db/database.js";
import { db, optionalText, type Row, rowToPeer } from "./rows.js";
import type { A2aPeer } from "./types.js";

/** A peer's id: the SHA-256 of its raw Ed25519 public key. */
export function deriveA2aPeerKeyId(publicKey: string): string {
  const keyId = deriveDeviceIdFromPublicKey(publicKey);
  if (!keyId) {
    throw new Error("a2a: peer public key is not a usable Ed25519 key");
  }
  return keyId;
}

export function getA2aPeer(peerId: string): A2aPeer | null {
  const row = db().prepare("SELECT * FROM a2a_peers WHERE peer_id = ?").get(peerId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToPeer(row) : null;
}

export function getA2aPeerByKeyId(keyId: string): A2aPeer | null {
  const row = db().prepare("SELECT * FROM a2a_peers WHERE key_id = ?").get(keyId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToPeer(row) : null;
}

export function listA2aPeers(): A2aPeer[] {
  const rows = db().prepare("SELECT * FROM a2a_peers ORDER BY created_at ASC").all() as Row[];
  return rows.map(rowToPeer);
}

export function getSelfA2aPeer(): A2aPeer | null {
  const row = db().prepare("SELECT * FROM a2a_peers WHERE is_self = 1 LIMIT 1").get() as
    | Record<string, unknown>
    | undefined;
  return row ? rowToPeer(row) : null;
}

/**
 * Record a peer by its key, or return the existing row for that key.
 *
 * The key is the identity, so a second call with the same key updates the label
 * and nothing else. A DIFFERENT key is a different peer and gets its own row --
 * that is what makes an unapproved key rotation fail closed instead of
 * inheriting the old peer's grants.
 */
export async function upsertA2aPeer(params: {
  /** Raw Ed25519 public key, base64url. The key id is derived from it. */
  publicKey: string;
  label?: string;
  isSelf?: boolean;
  now?: () => number;
}): Promise<A2aPeer> {
  const now = (params.now ?? Date.now)();
  const keyId = deriveA2aPeerKeyId(params.publicKey);
  const existing = getA2aPeerByKeyId(keyId);
  if (existing) {
    if (params.label !== undefined && params.label !== existing.label) {
      await runPlayerOneDbWrite(() =>
        db()
          .prepare("UPDATE a2a_peers SET label = ?, updated_at = ? WHERE peer_id = ?")
          .run(params.label ?? null, now, existing.peerId),
      );
      return { ...existing, label: optionalText(params.label), updatedAtMs: now };
    }
    return existing;
  }
  const peerId = crypto.randomUUID();
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `INSERT INTO a2a_peers (peer_id, key_id, public_key, label, is_self, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(peerId, keyId, params.publicKey, params.label ?? null, params.isSelf ? 1 : 0, now, now),
  );
  return {
    peerId,
    keyId,
    publicKey: params.publicKey,
    label: optionalText(params.label),
    isSelf: Boolean(params.isSelf),
    createdAtMs: now,
    updatedAtMs: now,
  };
}

/**
 * Set or clear this instance's own name for a peer, and nothing else.
 *
 * The label and `updated_at` only: the key, the key id and `is_self` are the
 * identity and a rename never touches them. Null clears it, and the page goes
 * back to naming the peer by its host. The caller has already decided the text
 * is acceptable (`pairing/rename-peer.ts`); this is the write.
 *
 * Null when there is no such row, so a rename cannot create one.
 */
export async function setA2aPeerLabel(params: {
  peerId: string;
  label: string | null;
  now?: () => number;
}): Promise<A2aPeer | null> {
  if (!getA2aPeer(params.peerId)) {
    return null;
  }
  const now = (params.now ?? Date.now)();
  await runPlayerOneDbWrite(() =>
    db()
      .prepare("UPDATE a2a_peers SET label = ?, updated_at = ? WHERE peer_id = ?")
      .run(params.label, now, params.peerId),
  );
  return getA2aPeer(params.peerId);
}

/**
 * Move an existing peer row onto a new key.
 *
 * Only ever used for THIS instance's own row after a local key rotation. Our
 * publications keep their ids, and every peer now sees a key it does not know
 * and has to re-pair. Never call this for a remote peer: accepting a new key
 * for an existing peer row is exactly the unapproved rotation `docs/access.md`
 * requires to fail closed, and a remote rotation is a new peer row plus a new
 * human approval.
 */
/**
 * Drop peer rows nobody approved and nothing references.
 *
 * A peer row is a NAME FOR A KEY, not an approval, and the pairing route
 * creates one for whoever asks -- it has to, because a pending request points
 * at a peer. That made an unauthenticated caller able to write to this table at
 * will: the independent review of chunks B and C measured thirty rows in 429 ms
 * from thirty fresh keypairs, and nothing ever swept them.
 *
 * So the row lives exactly as long as a reason to keep it: a grant in either
 * direction, a pairing request, or being us. Everything else goes. Called after
 * a request is deleted, and by the request store's own expiry prune, so a
 * probe's row leaves with the request it created.
 */
export async function pruneUnapprovedA2aPeers(): Promise<number> {
  const result = await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `DELETE FROM a2a_peers
          WHERE is_self = 0
            AND peer_id NOT IN (SELECT grantee_peer_id FROM a2a_grants)
            AND peer_id NOT IN (SELECT grantee_peer_id FROM a2a_pairing_requests)
            AND peer_id NOT IN (SELECT host_peer_id FROM a2a_published_agents)`,
      )
      .run(),
  );
  return Number((result as { changes?: number } | undefined)?.changes ?? 0);
}

export async function moveA2aPeerToKey(params: {
  peerId: string;
  publicKey: string;
  now?: () => number;
}): Promise<A2aPeer | null> {
  const now = (params.now ?? Date.now)();
  await runPlayerOneDbWrite(() =>
    db()
      .prepare("UPDATE a2a_peers SET key_id = ?, public_key = ?, updated_at = ? WHERE peer_id = ? AND is_self = 1")
      .run(deriveA2aPeerKeyId(params.publicKey), params.publicKey, now, params.peerId),
  );
  return getA2aPeer(params.peerId);
}
