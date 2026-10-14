/**
 * The 1p.db handle and the row coercions every A2A store module shares.
 *
 * Small on purpose: this is the seam where a raw SQLite row becomes a typed
 * record, and where the fail-closed rule for unreadable authority state lives.
 * The tables themselves are created by the one migration owner,
 * `../../player-one-db/schema.ts`; nothing here creates or alters a table.
 */

import type { DatabaseSync } from "node:sqlite";
import { A2A_OUTGOING_GRANT_DIRECTION, isA2aGrantDirection, isA2aGrantState } from "../../canon/a2a-grant-state.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { normalizeTeamChatCausalChain } from "../../sessions/team-chat.js";
import { isA2aConversationRole } from "../conversation/correlation.js";
import { parseA2aReturnRoute } from "../conversation/return-route.js";
import { normalizeA2aPublicTaskState } from "../conversation/task-state.js";
import type {
  A2aContext,
  A2aContextState,
  A2aGrant,
  A2aPairingRequest,
  A2aPeer,
  A2aPublishedAgent,
  A2aTask,
} from "./types.js";

export function db(): DatabaseSync {
  return getPlayerOneDb();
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
    description: optionalText(row.share_description),
    shareToken: optionalText(row.share_token),
    projectId: optionalText(row.project_id),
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
    returnOrigin: optionalText(row.return_origin),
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
  // All four or none: a row with half of what a link claimed can be neither
  // polled nor proved, and reads as a row that claimed nothing.
  const origin = optionalText(row.claimed_origin);
  const shareToken = optionalText(row.claimed_share_token);
  const hostAgentId = optionalText(row.claimed_host_agent_id);
  const peerPublicKey = optionalText(row.claimed_peer_public_key);
  const label = optionalText(row.claimed_label);
  const claimed = origin && shareToken && hostAgentId && peerPublicKey;
  // AN ASKING ROW WITHOUT ITS CLAIMS IS NOT A REQUEST. It is one the build
  // before made, which named a publication row instead: there is nowhere to
  // poll it and nothing to prove it from, so it must not be listed with a code
  // beside it. Null, like a direction this build does not know; it goes at its
  // expiry.
  if (direction === A2A_OUTGOING_GRANT_DIRECTION && !claimed) {
    return null;
  }
  return {
    requestId: String(row.request_id),
    direction,
    granteePeerId: String(row.grantee_peer_id),
    publicationId: String(row.publication_id),
    ...(claimed ? { claimed: { origin, shareToken, hostAgentId, peerPublicKey, ...(label ? { label } : {}) } } : {}),
    requesterProof: optionalText(row.requester_proof),
    ownerProof: optionalText(row.owner_proof),
    returnOrigin: optionalText(row.return_origin),
    holdsCode: row.code !== null && row.code !== undefined,
    remoteRequestId: optionalText(row.remote_request_id),
    attempts: Number(row.attempts),
    createdAtMs: Number(row.created_at),
    expiresAtMs: Number(row.expires_at),
  };
}

function isA2aContextState(value: unknown): value is A2aContextState {
  return value === "active" || value === "revoked" || value === "deleted";
}

/**
 * A stored conversation row, or null when its role or state is one this build
 * does not recognise.
 *
 * Null rather than a coerced default, for the same reason `rowToGrant` refuses:
 * the row decides whether a peer's message reaches a chat, and an unreadable
 * authorization-adjacent row must fail closed. A route that will not parse is
 * NOT null here, because the row is still a true record of the conversation --
 * it simply cannot deliver, which the delivery path reports as its own refusal.
 */
export function rowToContext(row: Row): A2aContext | null {
  const role = row.role;
  const state = row.state;
  if (!isA2aConversationRole(role) || !isA2aContextState(state)) {
    return null;
  }
  return {
    contextKey: String(row.context_key),
    grantId: String(row.grant_id),
    role,
    peerContextId: String(row.peer_context_id),
    localSessionKey: String(row.local_session_key),
    localAgentId: String(row.local_agent_id),
    localProjectId: optionalText(row.local_project_id),
    // Through the runtime's own normaliser, so a half-written pair (an id with
    // no hop, a hop with no id, a hop of zero) reads as no chain rather than as
    // a chain with plenty left.
    chain: normalizeTeamChatCausalChain({ id: optionalText(row.chain_id), hop: Number(row.chain_hop) }),
    returnRoute: parseA2aReturnRoute(String(row.return_route_json)),
    state,
    createdAtMs: Number(row.created_at),
    updatedAtMs: Number(row.updated_at),
  };
}

/**
 * A stored task row.
 *
 * Total rather than nullable: an unrecognised state normalises to `unknown`,
 * which is a truthful record, where dropping the row would lose the ordering
 * high-water mark and the job binding with it.
 */
export function rowToTask(row: Row): A2aTask {
  return {
    taskKey: String(row.task_key),
    contextKey: String(row.context_key),
    grantId: String(row.grant_id),
    peerTaskId: String(row.peer_task_id),
    state: normalizeA2aPublicTaskState(row.state),
    cancelRequestedAtMs: optionalNumber(row.cancel_requested_at),
    lastSeq: optionalNumber(row.last_seq),
    sendIdempotencyKey: optionalText(row.send_idempotency_key),
    requesterDeviceId: optionalText(row.requester_device_id),
    requesterConnId: optionalText(row.requester_conn_id),
    replyMark: optionalText(row.reply_mark),
    createdAtMs: Number(row.created_at),
    updatedAtMs: Number(row.updated_at),
  };
}
