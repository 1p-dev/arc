/**
 * Publication rows: an agent offered at an A2A endpoint, by us or by a peer.
 *
 * `hostPeerId` is who RUNS it, so `hostAgentId` is namespaced by authenticated
 * peer and two peers may publish the same name without colliding. Card URL and
 * display name are mutable metadata that a profile refresh may change; neither
 * is identity, so a rename can never merge or split a publication.
 */

import crypto from "node:crypto";
import { runEasyDbWrite } from "../../easy-db/database.js";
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

export function listA2aPublishedAgents(hostPeerId?: string): A2aPublishedAgent[] {
  const rows = (
    hostPeerId
      ? db().prepare("SELECT * FROM a2a_published_agents WHERE host_peer_id = ? ORDER BY created_at ASC").all(hostPeerId)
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
  /** The publisher's choice of project. Absent LEAVES what is there. */
  projectId?: string | null;
  now?: () => number;
}): Promise<A2aPublishedAgent> {
  const now = (params.now ?? Date.now)();
  const existing = findA2aPublishedAgent(params.hostPeerId, params.hostAgentId);
  if (existing) {
    const cardUrl = params.cardUrl ?? existing.cardUrl;
    const displayName = params.displayName ?? existing.displayName;
    // `undefined` leaves the project alone and `null` clears it back to the
    // default: an upsert that happens to omit the field must not silently
    // unfile somebody's publication.
    const projectId = params.projectId === undefined ? existing.projectId : (params.projectId ?? undefined);
    if (cardUrl === existing.cardUrl && displayName === existing.displayName && projectId === existing.projectId) {
      return existing;
    }
    await runEasyDbWrite(() =>
      db()
        .prepare(
          "UPDATE a2a_published_agents SET card_url = ?, display_name = ?, project_id = ?, updated_at = ? WHERE publication_id = ?",
        )
        .run(cardUrl ?? null, displayName ?? null, projectId ?? null, now, existing.publicationId),
    );
    return { ...existing, cardUrl, displayName, projectId, updatedAtMs: now };
  }
  const publicationId = crypto.randomUUID();
  await runEasyDbWrite(() =>
    db()
      .prepare(
        `INSERT INTO a2a_published_agents
           (publication_id, host_peer_id, host_agent_id, card_url, display_name, project_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        publicationId,
        params.hostPeerId,
        params.hostAgentId,
        params.cardUrl ?? null,
        params.displayName ?? null,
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
