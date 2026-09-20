/**
 * The five A2A records, as five types with five lifecycles.
 *
 * They are stated together because the whole design is that they are NOT one
 * thing: a peer is not an approval, an approval is not a registration, and a
 * pending request is not any of them. Keeping the shapes in one small file
 * makes the separation readable; each has its own store module beside this one.
 *
 * Every timestamp is epoch milliseconds, matching the tables around them.
 */

import type { A2aGrantDirection, A2aGrantState } from "../../canon/a2a-grant-state.js";

export type A2aPeer = {
  peerId: string;
  /** SHA-256 hex of the raw Ed25519 public key. The identity. */
  keyId: string;
  /** Raw Ed25519 public key, base64url. */
  publicKey: string;
  label?: string;
  /** True for this instance's own row. */
  isSelf: boolean;
  createdAtMs: number;
  updatedAtMs: number;
};

export type A2aPublishedAgent = {
  publicationId: string;
  /** The peer that RUNS this agent. */
  hostPeerId: string;
  /** The agent id on the host. Namespaced by `hostPeerId`, never global. */
  hostAgentId: string;
  cardUrl?: string;
  displayName?: string;
  createdAtMs: number;
  updatedAtMs: number;
};

export type A2aGrant = {
  grantId: string;
  direction: A2aGrantDirection;
  granteePeerId: string;
  publicationId: string;
  state: A2aGrantState;
  approvedAtMs?: number;
  revokedAtMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
};

export type A2aImportedAgent = {
  localAgentId: string;
  grantId: string;
  createdAtMs: number;
};

export type A2aPairingRequest = {
  requestId: string;
  direction: A2aGrantDirection;
  granteePeerId: string;
  publicationId: string;
  /** The requester's S256 commitment to its code. The code itself never crosses the wire. */
  codeHash: string;
  /**
   * The code in plain, present ONLY on the requesting side and only until the
   * request expires: that side's human has to be able to read it out again.
   * The owner's row never carries it.
   */
  code?: string;
  /** The id the OWNER assigned, which the requester quotes when it asks for a decision. */
  remoteRequestId?: string;
  attempts: number;
  createdAtMs: number;
  expiresAtMs: number;
};
