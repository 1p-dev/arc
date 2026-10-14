/**
 * Publication rows: an agent offered at an A2A endpoint, by us or by a peer.
 *
 * `hostPeerId` is who RUNS it, so `hostAgentId` is namespaced by authenticated
 * peer and two peers may publish the same name without colliding. The card URL,
 * the display name and the description are mutable metadata that a profile
 * refresh may change; none of them is identity, so a rename can never merge or
 * split a publication.
 *
 * THE SHARE TOKEN IS A SECRET AND AN INDEX AT THE SAME TIME. It is what a
 * person pastes, so every lookup for the public card and the pairing request
 * comes through `findA2aPublishedAgentByShareToken`, and the column is uniquely
 * indexed so one token can only ever answer with one row. It is NOT identity
 * either: rotating it is the supported way to stop honouring a link that was
 * forwarded somewhere it should not have been, and the publication, its grants
 * and its conversations all survive that.
 *
 * NO TOKEN MEANS NOT SHARED. Unpublishing clears it, so no link answers for the
 * agent at all while the row stays for the grants and conversations that point
 * at it; publishing again mints a fresh one (`pairing/publish.ts`).
 */

import crypto from "node:crypto";
import { runPlayerOneDbWrite } from "../../player-one-db/database.js";
import { isA2aShareTokenShape } from "../share-token.js";
import { db, optionalText, type Row, rowToPublication } from "./rows.js";
import type { A2aPublishedAgent } from "./types.js";

export function getA2aPublishedAgent(publicationId: string): A2aPublishedAgent | null {
  const row = db().prepare("SELECT * FROM a2a_published_agents WHERE publication_id = ?").get(publicationId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToPublication(row) : null;
}

export function findA2aPublishedAgent(hostPeerId: string, hostAgentId: string): A2aPublishedAgent | null {
  const row = db()
    .prepare("SELECT * FROM a2a_published_agents WHERE host_peer_id = ? AND host_agent_id = ?")
    .get(hostPeerId, hostAgentId) as Row | undefined;
  return row ? rowToPublication(row) : null;
}

/**
 * The publication a share token names, or null.
 *
 * SHAPE-CHECKED BEFORE THE READ, so a path segment that cannot be one of our
 * tokens costs a string test rather than a query, and so a malformed token and
 * a well-formed one nobody published take the same path to the same answer.
 */
export function findA2aPublishedAgentByShareToken(shareToken: string): A2aPublishedAgent | null {
  if (!isA2aShareTokenShape(shareToken)) {
    return null;
  }
  const row = db().prepare("SELECT * FROM a2a_published_agents WHERE share_token = ?").get(shareToken) as
    | Row
    | undefined;
  return row ? rowToPublication(row) : null;
}

export function listA2aPublishedAgents(hostPeerId?: string): A2aPublishedAgent[] {
  const rows = (
    hostPeerId
      ? db()
          .prepare("SELECT * FROM a2a_published_agents WHERE host_peer_id = ? ORDER BY created_at ASC")
          .all(hostPeerId)
      : db().prepare("SELECT * FROM a2a_published_agents ORDER BY created_at ASC").all()
  ) as Row[];
  return rows.map(rowToPublication);
}

/** Record a published agent, or refresh the mutable metadata of an existing one. */
export async function upsertA2aPublishedAgent(params: {
  hostPeerId: string;
  hostAgentId: string;
  cardUrl?: string;
  displayName?: string;
  /**
   * The share card's description. Absent LEAVES what is there; the empty string
   * clears it, which is how an operator removes a description they wrote.
   */
  description?: string;
  /**
   * The share link's token. Absent LEAVES what is there, a value replaces it,
   * and `null` clears it, which is what "not shared" is.
   */
  shareToken?: string | null;
  /** The publisher's choice of project. Absent LEAVES what is there. */
  projectId?: string | null;
  now?: () => number;
}): Promise<A2aPublishedAgent> {
  const now = (params.now ?? Date.now)();
  const existing = findA2aPublishedAgent(params.hostPeerId, params.hostAgentId);
  if (existing) {
    const cardUrl = params.cardUrl ?? existing.cardUrl;
    const displayName = params.displayName ?? existing.displayName;
    // The empty string is a real instruction here and `??` would swallow it: an
    // operator deleting the description they wrote must not silently keep it.
    const description = params.description === undefined ? existing.description : optionalText(params.description);
    const cleared = params.shareToken === null;
    const shareToken = cleared ? undefined : (params.shareToken ?? existing.shareToken);
    // `undefined` leaves the project alone and `null` clears it back to the
    // default: an upsert that happens to omit the field must not silently
    // unfile somebody's publication.
    const projectId = params.projectId === undefined ? existing.projectId : (params.projectId ?? undefined);
    if (
      cardUrl === existing.cardUrl &&
      displayName === existing.displayName &&
      description === existing.description &&
      shareToken === existing.shareToken &&
      projectId === existing.projectId
    ) {
      return existing;
    }
    await runPlayerOneDbWrite(() =>
      db()
        .prepare(
          `UPDATE a2a_published_agents
              SET card_url = ?, display_name = ?, share_description = ?, share_token = ?, project_id = ?, updated_at = ?
            WHERE publication_id = ?`,
        )
        .run(
          cardUrl ?? null,
          displayName ?? null,
          description ?? null,
          shareToken ?? null,
          projectId ?? null,
          now,
          existing.publicationId,
        ),
    );
    return { ...existing, cardUrl, displayName, description, shareToken, projectId, updatedAtMs: now };
  }
  const publicationId = crypto.randomUUID();
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `INSERT INTO a2a_published_agents
           (publication_id, host_peer_id, host_agent_id, card_url, display_name, share_description, share_token, project_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        publicationId,
        params.hostPeerId,
        params.hostAgentId,
        params.cardUrl ?? null,
        params.displayName ?? null,
        optionalText(params.description) ?? null,
        params.shareToken ?? null,
        params.projectId ?? null,
        now,
        now,
      ),
  );
  return {
    publicationId,
    hostPeerId: params.hostPeerId,
    hostAgentId: params.hostAgentId,
    cardUrl: optionalText(params.cardUrl),
    displayName: optionalText(params.displayName),
    description: optionalText(params.description),
    shareToken: optionalText(params.shareToken),
    projectId: optionalText(params.projectId ?? undefined),
    createdAtMs: now,
    updatedAtMs: now,
  };
}

/**
 * The project a published agent's conversations belong to, for the lane that
 * files them.
 *
 * NULL is not "no project": it is the instance's DEFAULT, which this module
 * deliberately does not resolve. The default is a live fact about the instance
 * and resolving it here would stamp a copy into every read; the caller that
 * files a conversation resolves it through the existing default resolver, once,
 * at the moment it files.
 */
export function getA2aPublicationProjectId(publicationId: string): string | null {
  return getA2aPublishedAgent(publicationId)?.projectId ?? null;
}
