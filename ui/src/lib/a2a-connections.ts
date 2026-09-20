/**
 * The agent-sharing wire vocabulary, UI side.
 *
 * A copy, and a deliberate one, in the manner of `agentExecutionKind.ts`: the
 * owners are `runtime/src/a2a/contract.ts` (the method names and the card
 * shapes), `runtime/src/gateway/protocol/schema/a2a.ts` (the row shapes) and
 * `runtime/src/canon/a2a-grant-state.ts` (states and directions). The UI cannot
 * import across the wire, so the choice is copy-and-pin or restate-the-logic,
 * and a copy pinned by a parity test is the lesser evil. That pin lives beside
 * the runtime owner, the way `agent-execution-kind.ui-parity.test.ts` does.
 *
 * Two rules travel with this file and are the reason it exists as one module
 * rather than as types scattered through the page. A pairing code appears in
 * exactly one result (`a2a.pair.code`) and one params (`a2a.pair.approve`), and
 * both calls are refused to anything that is not an authenticated person, so
 * the page makes them itself and never through an agent. And a list row never
 * carries a code: if you find yourself reading one off a row shape here, the
 * row is wrong, not the rule.
 */

/** The fifteen method names, exactly as the gateway advertises them. */
export const A2A_RPC = {
  publish: "a2a.publish",
  unpublish: "a2a.unpublish",
  publicationList: "a2a.publication.list",
  pairRequest: "a2a.pair.request",
  pairCode: "a2a.pair.code",
  pairClaim: "a2a.pair.claim",
  pairList: "a2a.pair.list",
  pairGet: "a2a.pair.get",
  pairApprove: "a2a.pair.approve",
  pairReject: "a2a.pair.reject",
  peerList: "a2a.peer.list",
  grantRevoke: "a2a.grant.revoke",
  importedList: "a2a.imported.list",
  importedRemove: "a2a.imported.remove",
} as const;

/**
 * The two a model may never call. Here so the page can assert it owns them,
 * and so a reader of this file learns the rule from the data rather than a
 * comment somewhere else.
 */
export const A2A_HUMAN_ONLY_RPC: readonly string[] = [A2A_RPC.pairCode, A2A_RPC.pairApprove];

export const A2A_GRANT_STATES = ["pending", "active", "revoked"] as const;
export type A2aGrantState = (typeof A2A_GRANT_STATES)[number];

export const A2A_GRANT_DIRECTIONS = ["import", "export"] as const;
export type A2aGrantDirection = (typeof A2A_GRANT_DIRECTIONS)[number];

export type A2aPeerRow = {
  peerId: string;
  /** The identity. Shown because two peers may carry the same label. */
  keyId: string;
  label?: string;
  isSelf: boolean;
  createdAtMs: number;
};

export type A2aPublicationRow = {
  publicationId: string;
  hostPeerId: string;
  hostAgentId: string;
  /** True when this instance hosts it, i.e. it is one of ours. */
  isLocal: boolean;
  displayName?: string;
  cardUrl?: string;
  createdAtMs: number;
};

export type A2aGrantRow = {
  grantId: string;
  direction: A2aGrantDirection;
  granteePeerId: string;
  publicationId: string;
  state: A2aGrantState;
  approvedAtMs?: number;
  revokedAtMs?: number;
  createdAtMs: number;
};

/** A pending request WITHOUT its secret. There is no code field, by design. */
export type A2aPairingRequestRow = {
  requestId: string;
  direction: A2aGrantDirection;
  granteePeerId: string;
  publicationId: string;
  attempts: number;
  createdAtMs: number;
  expiresAtMs: number;
  /** True when this side holds the code, i.e. we started the request. */
  holdsCode: boolean;
};

export type A2aImportedAgentRow = {
  localAgentId: string;
  grantId: string;
  peerId: string;
  publicationId: string;
  /** Registered and dispatchable are separate claims. */
  dispatchable: boolean;
  reason?: "grant_revoked" | "grant_pending";
  createdAtMs: number;
};

// ---------------------------------------------------------------------------
// Result shapes the page reads
// ---------------------------------------------------------------------------

export type A2aPublishResult = { publication: A2aPublicationRow; shareUrl: string };
export type A2aUnpublishResult = { publicationId: string; revokedGrants: number };
export type A2aPublicationListResult = { publications: A2aPublicationRow[] };
export type A2aPairRequestResult = {
  request: A2aPairingRequestRow;
  peer: A2aPeerRow;
  publication: A2aPublicationRow;
};
/** The only result in the family that carries a secret. */
export type A2aPairCodeResult = { requestId: string; code: string; expiresAtMs: number };
export type A2aPairClaimResult = {
  state: "approved" | "pending" | "expired" | "rejected";
  imported?: A2aImportedAgentRow;
};
export type A2aPairListResult = {
  requests: A2aPairingRequestRow[];
  peers: A2aPeerRow[];
  publications: A2aPublicationRow[];
};
export type A2aPairApproveResult = {
  grant: A2aGrantRow;
  peer: A2aPeerRow;
  publication: A2aPublicationRow;
};
export type A2aPeerListResult = { peers: A2aPeerRow[]; grants: A2aGrantRow[] };
export type A2aGrantRevokeResult = { grant: A2aGrantRow };
export type A2aImportedListResult = {
  imported: A2aImportedAgentRow[];
  peers: A2aPeerRow[];
  publications: A2aPublicationRow[];
};
export type A2aImportedRemoveResult = { localAgentId: string; revokedGrant: boolean };

// ---------------------------------------------------------------------------
// Words for the page
// ---------------------------------------------------------------------------

/**
 * What to call a peer. `keyId` rides along wherever the label does, shortened,
 * because a label is the operator's nickname for the other instance and two of
 * them may read the same; the key is what actually distinguishes them.
 */
export function peerName(peer: A2aPeerRow | undefined, peerId: string): string {
  const label = peer?.label?.trim();
  if (label) return label;
  return peer ? `Instance ${peer.keyId.slice(0, 8)}` : `Instance ${peerId.slice(0, 8)}`;
}

export function shortKeyId(keyId: string): string {
  return keyId.length > 16 ? `${keyId.slice(0, 16)}…` : keyId;
}

export function publicationName(publication: A2aPublicationRow | undefined, publicationId: string): string {
  const name = publication?.displayName?.trim();
  if (name) return name;
  return publication ? publication.hostAgentId : `Agent ${publicationId.slice(0, 8)}`;
}

/** Plain words for the authorization direction, from this instance's side. */
export function directionWords(direction: A2aGrantDirection): { noun: string; sentence: string } {
  return direction === "export"
    ? { noun: "They use ours", sentence: "Someone else's instance uses an agent of ours." }
    : { noun: "We use theirs", sentence: "We use an agent on someone else's instance." };
}

export function grantStateWords(state: A2aGrantState): string {
  if (state === "active") return "Approved";
  if (state === "pending") return "Waiting for approval";
  return "Ended";
}

/**
 * Why a shared agent cannot be used right now, in the operator's terms.
 *
 * The runtime names two causes. It has no name for the third, which is the one
 * that is true of every imported agent today: nothing can dispatch to a paired
 * instance until the conversation section lands. Saying "unavailable" and
 * stopping would be the grey collapse `ui-design` warns about, so the honest
 * sentence is written here rather than guessed at the call site.
 */
export function importedUnavailableReason(row: A2aImportedAgentRow): string | null {
  if (row.dispatchable) return null;
  if (row.reason === "grant_revoked") return "Access to this agent has ended. Ask the other side to share it again.";
  if (row.reason === "grant_pending") return "Waiting for the other side to approve. Nothing can be sent yet.";
  return "Shared agents cannot be messaged from this installation yet.";
}

/** Controls that belong to the instance that HOSTS an agent, never to us. */
export const REMOTE_AGENT_HOSTED_CONTROLS = [
  "model",
  "effort",
  "tools",
  "workspace",
  "memory",
] as const;

export const REMOTE_AGENT_CONTROL_REASON =
  "This agent runs on the instance that shared it. Its model, effort, tools, files and memory are set there.";
