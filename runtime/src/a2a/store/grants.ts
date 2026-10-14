/**
 * Grant rows, and the local registration an approved import gets.
 *
 * One responsibility, stated as a question: who may use what, and what is it
 * called here. A grant is one human approval pointing one way; the imported
 * registration is that approval's local projection and has no life of its own,
 * which is why the two live together and why the registration is keyed by
 * grant.
 *
 * `direction` is the AUTHORIZATION direction and never the transport
 * direction. Revocation is terminal: a second approval mints a new grant id
 * rather than reviving a row that already carried conversations.
 */

import crypto from "node:crypto";
import { isA2aGrantUsable, type A2aGrantDirection, type A2aGrantState } from "../../canon/a2a-grant-state.js";
import { runPlayerOneDbWrite } from "../../player-one-db/database.js";
import { ensureEntityLinked } from "../../projects/store.js";
import { normalizeA2aOrigin } from "../origin.js";
import { markA2aContextsRevoked } from "./contexts.js";
import { db, type Row, rowToGrant } from "./rows.js";
import type { A2aGrant, A2aImportedAgent } from "./types.js";

export function getA2aGrant(grantId: string): A2aGrant | null {
  const row = db().prepare("SELECT * FROM a2a_grants WHERE grant_id = ?").get(grantId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToGrant(row) : null;
}

/**
 * The one grant that is not revoked for this exact triple, if any.
 *
 * The triple is the whole key: a grant for another publication of the same
 * peer, or for the same publication in the other direction, is a different
 * grant and is not returned here.
 */
export function findLiveA2aGrant(params: {
  direction: A2aGrantDirection;
  granteePeerId: string;
  publicationId: string;
}): A2aGrant | null {
  const row = db()
    .prepare(
      `SELECT * FROM a2a_grants
        WHERE direction = ? AND grantee_peer_id = ? AND publication_id = ? AND state <> 'revoked'`,
    )
    .get(params.direction, params.granteePeerId, params.publicationId) as Row | undefined;
  return row ? rowToGrant(row) : null;
}

/**
 * The most recent grant for this triple whatever its state, revoked included.
 *
 * Only for telling an ALREADY AUTHENTICATED peer why it was refused: "you had
 * access and it was revoked" and "you never had access" are different operator
 * facts. Never use it to admit anything -- `findLiveA2aGrant` is the admission
 * question.
 */
export function findLatestA2aGrant(params: {
  direction: A2aGrantDirection;
  granteePeerId: string;
  publicationId: string;
}): A2aGrant | null {
  const row = db()
    .prepare(
      `SELECT * FROM a2a_grants
        WHERE direction = ? AND grantee_peer_id = ? AND publication_id = ?
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(params.direction, params.granteePeerId, params.publicationId) as Row | undefined;
  return row ? rowToGrant(row) : null;
}

export function listA2aGrants(filter?: { direction?: A2aGrantDirection; granteePeerId?: string }): A2aGrant[] {
  const clauses: string[] = [];
  const values: string[] = [];
  if (filter?.direction) {
    clauses.push("direction = ?");
    values.push(filter.direction);
  }
  if (filter?.granteePeerId) {
    clauses.push("grantee_peer_id = ?");
    values.push(filter.granteePeerId);
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  const rows = db()
    .prepare(`SELECT * FROM a2a_grants${where} ORDER BY created_at ASC`)
    .all(...values) as Row[];
  return rows.flatMap((row) => {
    const grant = rowToGrant(row);
    return grant ? [grant] : [];
  });
}

export async function createA2aGrant(params: {
  direction: A2aGrantDirection;
  granteePeerId: string;
  publicationId: string;
  state?: A2aGrantState;
  /**
   * Where the peer may call back, from the SIGNED pairing request that earned
   * this grant. Written here and nowhere else: there is deliberately no updater
   * for this column, because the address was in the code the two people
   * compared and in the sentence the approving person read.
   */
  returnOrigin?: string | null;
  now?: () => number;
}): Promise<A2aGrant> {
  const now = (params.now ?? Date.now)();
  const state: A2aGrantState = params.state ?? "pending";
  const grantId = crypto.randomUUID();
  const returnOrigin = normalizeA2aOrigin(params.returnOrigin);
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `INSERT INTO a2a_grants
           (grant_id, direction, grantee_peer_id, publication_id, state, return_origin, approved_at, revoked_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        grantId,
        params.direction,
        params.granteePeerId,
        params.publicationId,
        state,
        returnOrigin,
        state === "active" ? now : null,
        now,
        now,
      ),
  );
  return {
    grantId,
    direction: params.direction,
    granteePeerId: params.granteePeerId,
    publicationId: params.publicationId,
    state,
    ...(returnOrigin ? { returnOrigin } : {}),
    approvedAtMs: state === "active" ? now : undefined,
    createdAtMs: now,
    updatedAtMs: now,
  };
}

/**
 * Where a peer may call this instance back for one grant, or null.
 *
 * THE ONE READ for the return address, so a caller cannot reach past it to the
 * row and treat the column as advisory. Null for a grant that is not live: a
 * revoked grant authorises nothing, and an address on a dead grant is exactly
 * the stale reach `docs/access.md` requires to fail closed.
 */
export function a2aGrantReturnOrigin(grantId: string): string | null {
  const grant = getA2aGrant(grantId);
  if (!grant || !isA2aGrantUsable(grant.state)) {
    return null;
  }
  return grant.returnOrigin ?? null;
}

/**
 * Move a pending grant to active.
 *
 * A revoked grant is NOT reopened: the update names `state = 'pending'`, so
 * approving a revoked grant affects no rows and returns null. Reviving one
 * would make revocation mean "pause" and would hand a new approval the revoked
 * grant's conversations.
 */
export async function activateA2aGrant(grantId: string, now: () => number = Date.now): Promise<A2aGrant | null> {
  const at = now();
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        "UPDATE a2a_grants SET state = 'active', approved_at = ?, updated_at = ? WHERE grant_id = ? AND state = 'pending'",
      )
      .run(at, at, grantId),
  );
  const grant = getA2aGrant(grantId);
  return grant?.state === "active" ? grant : null;
}

/**
 * Revoke a grant. Terminal, and idempotent: revoking twice is not an error.
 *
 * The grant's live conversations end with it, in the same write. This is the
 * one place every revocation passes through -- the operator RPC and the roster
 * removal both reach it -- so the fact "a revoked grant has no live
 * conversations" has one owner and cannot be forgotten by a future third
 * caller. `markA2aContextsRevoked` had no production caller at all while its
 * own comment claimed one, which left every conversation on a revoked grant
 * reading `active` to an operator; nothing could act on it, because the ingress
 * rechecks the grant, but a cached state that disagrees with the authority
 * behind it is exactly the column a later outbound path is tempted to read
 * instead of rechecking.
 */
export async function revokeA2aGrant(grantId: string, now: () => number = Date.now): Promise<A2aGrant | null> {
  const at = now();
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        "UPDATE a2a_grants SET state = 'revoked', revoked_at = ?, updated_at = ? WHERE grant_id = ? AND state <> 'revoked'",
      )
      .run(at, at, grantId),
  );
  await markA2aContextsRevoked(grantId, now);
  return getA2aGrant(grantId);
}

// ---------------------------------------------------------------------------
// Imported registrations: an approved import grant's local projection
// ---------------------------------------------------------------------------

export function getA2aImportedAgent(localAgentId: string): A2aImportedAgent | null {
  const row = db().prepare("SELECT * FROM a2a_imported_agents WHERE local_agent_id = ?").get(localAgentId) as
    | Record<string, unknown>
    | undefined;
  return row
    ? { localAgentId: String(row.local_agent_id), grantId: String(row.grant_id), createdAtMs: Number(row.created_at) }
    : null;
}

export function getA2aImportedAgentByGrant(grantId: string): A2aImportedAgent | null {
  const row = db().prepare("SELECT * FROM a2a_imported_agents WHERE grant_id = ?").get(grantId) as
    | Record<string, unknown>
    | undefined;
  return row
    ? { localAgentId: String(row.local_agent_id), grantId: String(row.grant_id), createdAtMs: Number(row.created_at) }
    : null;
}

export function listA2aImportedAgents(): A2aImportedAgent[] {
  const rows = db().prepare("SELECT * FROM a2a_imported_agents ORDER BY created_at ASC").all() as Row[];
  return rows.map((row) => ({
    localAgentId: String(row.local_agent_id),
    grantId: String(row.grant_id),
    createdAtMs: Number(row.created_at),
  }));
}

/**
 * Forget a local registration.
 *
 * The row only, and never the grant: ending authority and taking the roster row
 * away are two operator actions, and `docs/access.md` keeps them apart. The
 * caller that wants both does both, in that order.
 */
export async function deleteA2aImportedAgent(localAgentId: string): Promise<boolean> {
  const existing = getA2aImportedAgent(localAgentId);
  if (!existing) {
    return false;
  }
  await runPlayerOneDbWrite(() =>
    db().prepare("DELETE FROM a2a_imported_agents WHERE local_agent_id = ?").run(localAgentId),
  );
  return true;
}

/**
 * Bind a local canonical agent id to an import grant.
 *
 * Idempotent on the grant: a reconnect or a retried approval returns the
 * existing registration rather than minting a second roster row, which is the
 * duplicate-roster defect `docs/access.md` calls out by name. It returns it
 * untouched, project included: a second claim does not move an agent.
 *
 * `projectId` FILES THE NEW AGENT WHERE THE IMPORT HAPPENED, through the same
 * membership write every other agent gets (`ensureEntityLinked`, which
 * `agents/registry/create.ts` reaches for a forged agent), and in the SAME
 * transaction as the mapping. So the two land together or neither does: an
 * import can never be a mapped agent left in the default project because its
 * link failed, which is the defect this parameter exists for. Absent leaves
 * the agent unlinked, which is what every import did before and what the boot
 * reconcile files in the default project.
 */
export async function registerA2aImportedAgent(params: {
  localAgentId: string;
  grantId: string;
  projectId?: string;
  now?: () => number;
}): Promise<A2aImportedAgent> {
  const existing = getA2aImportedAgentByGrant(params.grantId);
  if (existing) {
    return existing;
  }
  const now = (params.now ?? Date.now)();
  await runPlayerOneDbWrite(() => {
    const handle = db();
    handle.exec("BEGIN IMMEDIATE");
    try {
      handle
        .prepare("INSERT INTO a2a_imported_agents (local_agent_id, grant_id, created_at) VALUES (?, ?, ?)")
        .run(params.localAgentId, params.grantId, now);
      if (params.projectId) {
        ensureEntityLinked("agent", params.localAgentId, [params.projectId]);
      }
      handle.exec("COMMIT");
    } catch (error) {
      handle.exec("ROLLBACK");
      throw error;
    }
  });
  return { localAgentId: params.localAgentId, grantId: params.grantId, createdAtMs: now };
}
