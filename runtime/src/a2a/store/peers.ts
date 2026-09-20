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
import { runEasyDbWrite } from "../../easy-db/database.js";
// The one Ed25519 fingerprint derivation in this runtime. Named for devices
// because devices got here first; the derivation is the key's, not the
// device's, and a private copy here would be a second spelling of one id.
import { deriveDeviceIdFromPublicKey } from "../../infra/device-identity.js";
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
      await runEasyDbWrite(() =>
        db().prepare("UPDATE a2a_peers SET label = ?, updated_at = ? WHERE peer_id = ?").run(
          params.label ?? null,
          now,
          existing.peerId,
        ),
      );
      return { ...existing, label: optionalText(params.label), updatedAtMs: now };
    }
    return existing;
  }
  const peerId = crypto.randomUUID();
  await runEasyDbWrite(() =>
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
 * Move an existing peer row onto a new key.
 *
 * Only ever used for THIS instance's own row after a local key rotation. Our
 * publications keep their ids, and every peer now sees a key it does not know
 * and has to re-pair. Never call this for a remote peer: accepting a new key
 * for an existing peer row is exactly the unapproved rotation `docs/access.md`
 * requires to fail closed, and a remote rotation is a new peer row plus a new
 * human approval.
 */
export async function moveA2aPeerToKey(params: {
  peerId: string;
  publicKey: string;
  now?: () => number;
}): Promise<A2aPeer | null> {
  const now = (params.now ?? Date.now)();
  await runEasyDbWrite(() =>
    db()
      .prepare("UPDATE a2a_peers SET key_id = ?, public_key = ?, updated_at = ? WHERE peer_id = ? AND is_self = 1")
      .run(deriveA2aPeerKeyId(params.publicKey), params.publicKey, now, params.peerId),
  );
  return getA2aPeer(params.peerId);
}
