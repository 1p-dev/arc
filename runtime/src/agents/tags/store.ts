/**
 * Agent tags: the tabs the agents page groups by, and the reserved `System`
 * marker the project policy is derived from.
 *
 * Rows live in the orchestration store (`agent_tags`, `tag_order`), seeded with
 * the default layout on a fresh install. Two rules are not cosmetic: `System`
 * may not be granted to an ordinary agent, and it may not be taken away from a
 * required one, because `syncSystemAgentProjectPolicy` turns that tag into
 * membership of every Project.
 */
import { repairRequiredSystemAgentTagsInDb } from "../../player-one-db/orchestration-schema.js";
import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { setSystemAgentIds } from "../../projects/store.js";
import {
  ENGRAM_AGENT_ID,
  isRequiredSystemAgentId,
  isSystemAgentTag,
  SYSTEM_AGENT_TAG,
} from "../policy/system-agents.js";

export interface TagWithCount {
  tag: string;
  position: number;
  agentCount: number;
}

/** List all unique tags ordered by position, with agent counts.
 *  Filters out tag rows whose agent no longer has a workspace row (agent was deleted). */
export function listTags(): TagWithCount[] {
  const db = getOrchestrationDb();
  const rows = db
    .prepare(
      `SELECT t.tag, COALESCE(o.position, 999999) AS position, COUNT(t.agentId) AS agentCount
       FROM agent_tags t
       LEFT JOIN tag_order o ON o.tag = t.tag
       WHERE t.agentId IN (SELECT agentId FROM workspaces WHERE agentId IS NOT NULL)
       GROUP BY t.tag
       ORDER BY COALESCE(o.position, 999999), t.tag`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    tag: r.tag as string,
    position: r.position as number,
    agentCount: r.agentCount as number,
  }));
}

/** Get all tags for a specific agent. */
export function getAgentTags(agentId: string): string[] {
  const db = getOrchestrationDb();
  const rows = db.prepare("SELECT tag FROM agent_tags WHERE agentId = ? ORDER BY tag").all(agentId) as Array<{
    tag: string;
  }>;
  return rows.map((r) => r.tag);
}

export function getSystemTaggedAgentIds(): string[] {
  const rows = getOrchestrationDb()
    .prepare("SELECT DISTINCT agentId FROM agent_tags WHERE lower(tag) = lower(?) ORDER BY agentId")
    .all(SYSTEM_AGENT_TAG) as Array<{ agentId: string }>;
  return rows.map((row) => row.agentId);
}

/** Restore every reserved System tag before deriving project membership from it. */
export function repairRequiredSystemAgentTags(): string[] {
  repairRequiredSystemAgentTagsInDb(getOrchestrationDb());
  return getSystemTaggedAgentIds();
}

export function syncSystemAgentProjectPolicy(): string[] {
  const agentIds = getSystemTaggedAgentIds();
  setSystemAgentIds(agentIds);
  return agentIds;
}

/** Replace all editable tags while protecting the reserved System marker. */
export function setAgentTags(agentId: string, tags: string[]): string[] {
  if (agentId === ENGRAM_AGENT_ID) {
    throw new Error("protected_system_agent");
  }
  const db = getOrchestrationDb();
  const current = getAgentTags(agentId);
  const currentlySystem = current.some(isSystemAgentTag);
  const requestedSystem = tags.some(isSystemAgentTag);
  if (requestedSystem && !currentlySystem && !isRequiredSystemAgentId(agentId)) {
    throw new Error("system_tag_reserved");
  }
  if (currentlySystem && !requestedSystem) {
    throw new Error("system_tag_required");
  }
  const canonicalTags = [
    ...new Map(
      tags
        .map((tag) => {
          const trimmed = tag.trim();
          const canonical = isSystemAgentTag(trimmed) ? SYSTEM_AGENT_TAG : trimmed;
          return [canonical.toLocaleLowerCase(), canonical] as const;
        })
        .filter(([, tag]) => Boolean(tag)),
    ).values(),
  ];
  if (isRequiredSystemAgentId(agentId) && !canonicalTags.some(isSystemAgentTag)) {
    canonicalTags.push(SYSTEM_AGENT_TAG);
  }
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM agent_tags WHERE agentId = ?").run(agentId);
    const insert = db.prepare("INSERT INTO agent_tags (agentId, tag) VALUES (?, ?)");
    for (const tag of canonicalTags) {
      const trimmed = tag.trim();
      if (trimmed) {
        insert.run(agentId, trimmed);
      }
    }
    // Ensure new tags get a position entry
    const maxRow = db.prepare("SELECT MAX(position) AS maxPos FROM tag_order").get() as
      | { maxPos: number | null }
      | undefined;
    let nextPos = (maxRow?.maxPos ?? -1) + 1;
    const insertOrder = db.prepare("INSERT OR IGNORE INTO tag_order (tag, position) VALUES (?, ?)");
    for (const tag of canonicalTags) {
      const trimmed = tag.trim();
      if (trimmed) {
        insertOrder.run(trimmed, nextPos++);
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  if (currentlySystem || requestedSystem || isRequiredSystemAgentId(agentId)) {
    syncSystemAgentProjectPolicy();
  }
  return canonicalTags;
}

/** Set the display order of tags (receives ordered array of tag names). */
export function reorderTags(orderedTags: string[]): void {
  const db = getOrchestrationDb();
  db.exec("BEGIN");
  try {
    const upsert = db.prepare(
      "INSERT INTO tag_order (tag, position) VALUES (?, ?) ON CONFLICT(tag) DO UPDATE SET position = excluded.position",
    );
    orderedTags.forEach((tag, i) => upsert.run(tag, i));
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Bulk fetch: agentId -> tags[] for all agents that have tags. */
export function getAllAgentTags(): Map<string, string[]> {
  const db = getOrchestrationDb();
  const rows = db.prepare("SELECT agentId, tag FROM agent_tags ORDER BY agentId, tag").all() as Array<{
    agentId: string;
    tag: string;
  }>;
  const map = new Map<string, string[]>();
  for (const row of rows) {
    const existing = map.get(row.agentId);
    if (existing) {
      existing.push(row.tag);
    } else {
      map.set(row.agentId, [row.tag]);
    }
  }
  return map;
}
