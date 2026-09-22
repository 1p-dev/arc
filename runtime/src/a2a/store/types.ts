/**
 * The seven A2A records, as seven types with seven lifecycles.
 *
 * They are stated together because the whole design is that they are NOT one
 * thing: a peer is not an approval, an approval is not a registration, a pending
 * request is not any of them, and a conversation outlives every task in it.
 * Keeping the shapes in one small file makes the separation readable; each has
 * its own store module beside this one.
 *
 * Every timestamp is epoch milliseconds, matching the tables around them.
 */

import type { A2aGrantDirection, A2aGrantState } from "../../canon/a2a-grant-state.js";
import type { TeamChatCausalChain } from "../../sessions/team-chat.js";
import type { A2aConversationRole } from "../conversation/correlation.js";
import type { A2aReturnRoute } from "../conversation/return-route.js";
import type { A2aPublicTaskState } from "../conversation/task-state.js";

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
  /**
   * The A2A PROTOCOL endpoint, `<origin>/__a2a__/agent/<hostAgentId>`.
   *
   * Not the share link any more, and the distinction is load-bearing:
   * `transport/target.ts` resolves a grant to this URL and posts JSON-RPC at
   * it, while what a person is sent and pastes is `shareToken` below. On a
   * PEER'S row it is derived from the origin our person pasted plus the agent
   * id the owner answered with, which the spoken code binds.
   */
  cardUrl?: string;
  /**
   * The name on the share card. Authored FOR THE SHARE, never the name the
   * owning operator uses privately (operator ruling, 2026-09-20).
   */
  displayName?: string;
  /** The light description on the share card. Authored the same way. */
  description?: string;
  /**
   * The unguessable half of the share link.
   *
   * Ours to mint on our own publications and rotate on unpublish or "new link";
   * on a peer's row it is the token our person pasted, kept so a profile
   * refresh can ask again. Absent on a row written before share tokens existed,
   * which simply has no link to show.
   */
  shareToken?: string;
  /**
   * Which project this publication's conversations belong to, chosen by the
   * PUBLISHER. Absent means the instance's default project, resolved at read
   * time so a publication made before a default existed does not carry a stale
   * id. A peer never names it: that would be the caller deciding an owner's
   * filing (operator ruling, 2026-09-20).
   */
  projectId?: string;
  createdAtMs: number;
  updatedAtMs: number;
};

export type A2aGrant = {
  grantId: string;
  direction: A2aGrantDirection;
  granteePeerId: string;
  publicationId: string;
  state: A2aGrantState;
  /**
   * The REQUESTING side's return address for this pairing, as
   * `https://host[:port]`, or absent when it had none to give.
   *
   * One meaning in both directions, which is the only way a column like this
   * stays readable: it is always the address of the instance that ASKED. On the
   * hosting side's export grant it is where that instance may send a later
   * message; on the requesting side's own import grant it is the record of what
   * it published to them.
   *
   * SET ONCE, from the approved pairing, and never updated. It was in the
   * signed pairing request and in the code the two people compared, and the
   * approving person was told in words that approving lets their instance send
   * later messages back to it; a value that could change afterwards would be a
   * conversation quietly redirected past the approval that allowed it. Changing
   * where an instance can be reached means pairing again.
   *
   * Absent is legitimate. Answers inside a task come back on the requester's
   * own outbound exchange, so an instance with no public URL can hold a
   * conversation and simply cannot be sent a later follow-up.
   */
  returnOrigin?: string;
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

/**
 * What the installation behind a pasted link SAID about itself, unproved.
 *
 * The origin and the token are what this side's person pasted; the key and the
 * agent id are from the unsigned reply to the request, so they are whatever
 * answered the link chose to say and both are things a stranger can hold. They
 * name no peer row and no publication row until the owner's proof verifies
 * (`pairing/outgoing.ts`); until then they are facts ABOUT this request and
 * about nothing else in the database.
 */
export type A2aPairingClaimedOwner = {
  origin: string;
  shareToken: string;
  hostAgentId: string;
  peerPublicKey: string;
  /** This side's own name for the other installation, typed with the link. */
  label?: string;
};

export type A2aPairingRequest = {
  requestId: string;
  direction: A2aGrantDirection;
  granteePeerId: string;
  /**
   * OWNER SIDE: the publication being asked for, which is this installation's
   * own. EMPTY on the asking side's row: what that request is for is `claimed`,
   * and it becomes a publication row only once it is proved.
   */
  publicationId: string;
  /** ASKING SIDE: what the link's installation claimed. Absent on the owner's row. */
  claimed?: A2aPairingClaimedOwner;
  /**
   * OWNER SIDE: the asking installation's proof of knowledge, once it has landed.
   *
   * A MAC under the secret the asking person copied out, over the pairing as
   * the ASKING side sees it. The secret the owner's person enters is checked
   * against this and nothing else. A row without one cannot be approved by any
   * secret, which is what a request whose `pair/prove` never arrived is.
   */
  requesterProof?: string;
  /**
   * OWNER SIDE: this installation's own proof, written by the approval that
   * CONSUMED the row.
   *
   * Present means approved: the row can never be approved again, and it stays
   * only so the asking side's next status call can fetch this and verify it
   * before importing anything. It goes when the row expires.
   */
  ownerProof?: string;
  /**
   * The REQUESTING side's return address, from the signed request body.
   *
   * Kept on the owner's row because the owner needs it three times after the
   * request: to show its person what they are approving, to rebuild the
   * transcript the proofs are over, and to put it on the grant. Absent when the
   * requester has no public URL.
   */
  returnOrigin?: string;
  /**
   * WHETHER this side holds the code (the secret its own person copies out),
   * which is the only thing about it that belongs on a row every reader sees.
   * True on the ASKING side's row alone: the owner never stores the secret at
   * all. The code itself is not on this type:
   * `listA2aPairingRequests` and `getA2aPairingRequest` handed the plaintext to
   * every caller, and three call sites remembered to strip it. One accessor
   * returns it now -- `readA2aPairingRequestCode` -- and its callers are the
   * two in `pairing/outgoing.ts`: the reader that shows it to this side's own
   * person, and the check of the owner's proof.
   */
  holdsCode: boolean;
  /** The id the OWNER assigned, which the requester quotes when it asks for a decision. */
  remoteRequestId?: string;
  attempts: number;
  createdAtMs: number;
  expiresAtMs: number;
};

/**
 * A conversation's lifecycle, from this instance's side.
 *
 * `revoked` and `deleted` are separate because they refuse differently: a
 * revoked conversation lost its authority and a deleted one lost its chat, and
 * an operator who sees the wrong one goes looking in the wrong place. Neither is
 * ever reopened -- `docs/conversations.md` forbids a late reply recreating a
 * deleted chat, and a revocation is terminal on the grant it came from.
 */
export type A2aContextState = "active" | "revoked" | "deleted";

export type A2aContext = {
  /** `<grantId>:<peerContextId>`, from `conversation/correlation.ts`. */
  contextKey: string;
  grantId: string;
  /** OUR role: client when we call the peer, server when it calls us. */
  role: A2aConversationRole;
  peerContextId: string;
  /** The local chat that owns this conversation. Never told to the peer. */
  localSessionKey: string;
  /** The canonical LOCAL agent id, never the peer's spelling of it. */
  localAgentId: string;
  /** Selected by THIS instance. A caller's project id is not local authority. */
  localProjectId?: string;
  /**
   * How far this exchange has gone, so the next hop out can be refused.
   *
   * Absent is a chain nobody has started: a first contact, or a human who broke
   * the chain by typing into the chat. It is durable on the row rather than in
   * memory because a turn begun before a restart answers after it, and a bound
   * that resets with the process is not a bound.
   */
  chain?: TeamChatCausalChain;
  /** Null when the stored column could not be read; the conversation then delivers nothing. */
  returnRoute: A2aReturnRoute | null;
  state: A2aContextState;
  createdAtMs: number;
  updatedAtMs: number;
};

export type A2aTask = {
  /** `<grantId>:<peerTaskId>`, from `conversation/correlation.ts`. */
  taskKey: string;
  contextKey: string;
  grantId: string;
  peerTaskId: string;
  /** The last PUBLIC state observed. Not what we asked for. */
  state: A2aPublicTaskState;
  /** When we asked the peer to cancel. A request is not a terminal success. */
  cancelRequestedAtMs?: number;
  /** Ordering high-water mark, for dedup on a resubscribe. */
  lastSeq?: number;
  /**
   * CLIENT ROLE. The key this exchange's delivery notices are written under, so
   * a boot sweep continues the sequence the live send started rather than
   * opening a second one about the same message. Absent on a row from before
   * the column existed, and on every hosted task.
   */
  sendIdempotencyKey?: string;
  /**
   * CLIENT ROLE. The device and connection that asked for this exchange, which
   * is what the remote half of Stop compares instead of the run owner it does
   * not have.
   */
  requesterDeviceId?: string;
  requesterConnId?: string;
  /**
   * SERVER ROLE. The transcript mark this task's message was admitted at, so a
   * reconnect asks for this task's reply rather than the conversation's tail.
   */
  replyMark?: string;
  createdAtMs: number;
  updatedAtMs: number;
};
