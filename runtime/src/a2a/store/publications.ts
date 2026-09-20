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
  now?: () => number;
}): Promise<A2aPublishedAgent> {
  const now = (params.now ?? Date.now)();
  const existing = findA2aPublishedAgent(params.hostPeerId, params.hostAgentId);
  if (existing) {
    const cardUrl = params.cardUrl ?? existing.cardUrl;
    const displayName = params.displayName ?? existing.displayName;
    if (cardUrl === existing.cardUrl && displayName === existing.displayName) {
      return existing;
    }
    await runEasyDbWrite(() =>
      db()
        .prepare("UPDATE a2a_published_agents SET card_url = ?, display_name = ?, updated_at = ? WHERE publication_id = ?")
        .run(cardUrl ?? null, displayName ?? null, now, existing.publicationId),
    );
    return { ...existing, cardUrl, displayName, updatedAtMs: now };
  }
  const publicationId = crypto.randomUUID();
  await runEasyDbWrite(() =>
    db()
      .prepare(
        `INSERT INTO a2a_published_agents
           (publication_id, host_peer_id, host_agent_id, card_url, display_name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        publicationId,
        params.hostPeerId,
        params.hostAgentId,
        params.cardUrl ?? null,
        params.displayName ?? null,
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
    createdAtMs: now,
    updatedAtMs: now,
  };
}
