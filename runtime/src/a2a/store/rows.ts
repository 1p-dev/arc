/**
 * The easy.db handle and the row coercions every A2A store module shares.
 *
 * Small on purpose: this is the seam where a raw SQLite row becomes a typed
 * record, and where the fail-closed rule for unreadable authority state lives.
 * The tables themselves are created by the one migration owner,
 * `../../easy-db/schema.ts`; nothing here creates or alters a table.
 */

import type { DatabaseSync } from "node:sqlite";
import { type A2aGrantDirection, type A2aGrantState, isA2aGrantDirection, isA2aGrantState } from "../../canon/a2a-grant-state.js";
import { getEasyDb } from "../../easy-db/database.js";
import type { A2aGrant, A2aPairingRequest, A2aPeer, A2aPublishedAgent } from "./types.js";

export function db(): DatabaseSync {
  return getEasyDb();
}

export type Row = Record<string, unknown>;

export function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function rowToPeer(row: Row): A2aPeer {
  return {
    peerId: String(row.peer_id),
    keyId: String(row.key_id),
    publicKey: String(row.public_key),
    label: optionalText(row.label),
    isSelf: Number(row.is_self) === 1,
    createdAtMs: Number(row.created_at),
    updatedAtMs: Number(row.updated_at),
  };
}

export function rowToPublication(row: Row): A2aPublishedAgent {
  return {
    publicationId: String(row.publication_id),
    hostPeerId: String(row.host_peer_id),
    hostAgentId: String(row.host_agent_id),
    cardUrl: optionalText(row.card_url),
    displayName: optionalText(row.display_name),
    createdAtMs: Number(row.created_at),
    updatedAtMs: Number(row.updated_at),
  };
}

/**
 * A stored grant row, or null when the row carries a direction or state this
 * build does not recognise. Null rather than a coerced default: an unreadable
 * authorization state must fail closed, and every caller treats a missing grant
 * as "no access".
 */
export function rowToGrant(row: Row): A2aGrant | null {
  const direction = row.direction;
  const state = row.state;
  if (!isA2aGrantDirection(direction) || !isA2aGrantState(state)) {
    return null;
  }
  return {
    grantId: String(row.grant_id),
    direction,
    granteePeerId: String(row.grantee_peer_id),
    publicationId: String(row.publication_id),
    state,
    approvedAtMs: optionalNumber(row.approved_at),
    revokedAtMs: optionalNumber(row.revoked_at),
    createdAtMs: Number(row.created_at),
    updatedAtMs: Number(row.updated_at),
  };
}

export function rowToPairingRequest(row: Row): A2aPairingRequest | null {
  const direction = row.direction;
  if (!isA2aGrantDirection(direction)) {
    return null;
  }
  return {
    requestId: String(row.request_id),
    direction,
    granteePeerId: String(row.grantee_peer_id),
    publicationId: String(row.publication_id),
    codeHash: String(row.code_hash),
    code: optionalText(row.code),
    remoteRequestId: optionalText(row.remote_request_id),
    attempts: Number(row.attempts),
    createdAtMs: Number(row.created_at),
    expiresAtMs: Number(row.expires_at),
  };
}
