// Every non-instance item a full restore did not restore, grouped by why, for
// the finished page, the agent's confirm card and `backup_status`.
//
// Always display names, never raw ids or session keys. Archive-supplied text
// is scrubbed of control/format characters and credential tokens before it is
// kept on the import record.

import { ENGRAM_AGENT_ID } from "../agents/policy/system-agents.js";
import { getOrchestrationDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { isWritableAgentId } from "./agent-target-id.js";
import { hasApplier } from "./apply.js";
import {
  INSTANCE_ENTITY_TYPE,
  type EntityTypeV7,
  type FullRestoreLeftOut,
  type PreviewItemProblem,
  type RestoreUnrestoredItem,
} from "./full-contracts.js";
import type { EntityDiff } from "./import-types.js";
import { countFullRestoreLeftOut, scrubBackupStatusText } from "./progress.js";

export { countFullRestoreLeftOut };

/** The most names stored per group on an import record; `total` always holds the exact count. */
export const MAX_KEPT_ITEMS_STORED = 50;

/** The most names shown inline per group before "and N more". */
export const MAX_KEPT_ITEMS_SHOWN = 5;

const MAX_ITEM_NAME = 200;

export interface LeftOutEntity {
  sourceKey: string;
  targetId: string;
  operation: string;
}

export interface LeftOutLookups {
  isEngramWorkspace?: (targetId: string) => boolean;
  liveWorkspaceName?: (targetId: string) => string | null;
  hasApplier?: (type: string) => boolean;
}

const FALLBACK_BY_TYPE: Record<string, string> = {
  agent: "an agent",
  workspace: "a workspace",
  memorySystem: "a Memory Space",
  contactList: "a contact list",
  job: "a job",
  flow: "a flow",
  flowProvider: "a flow provider",
  scheduledTask: "a scheduled task",
  skill: "a shared skill",
  projectSkill: "a project skill",
  systemNote: "a skill note",
  chat: "a chat",
};

function defaultIsEngramWorkspace(targetId: string): boolean {
  try {
    const row = getOrchestrationDb()
      .prepare("SELECT agentId FROM workspaces WHERE id = ?")
      .get(...sqlParams(targetId)) as { agentId: string | null } | undefined;
    return row?.agentId === ENGRAM_AGENT_ID;
  } catch {
    return false;
  }
}

function defaultLiveWorkspaceName(targetId: string): string | null {
  try {
    const row = getOrchestrationDb()
      .prepare("SELECT name FROM workspaces WHERE id = ?")
      .get(...sqlParams(targetId)) as { name: string | null } | undefined;
    return row?.name ?? null;
  } catch {
    return null;
  }
}

function defaultHasApplier(type: string): boolean {
  return hasApplier(type as EntityTypeV7);
}

function cleanDisplayName(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const plain = scrubBackupStatusText(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " "))
    .replace(/\s+/gu, " ")
    .trim();
  if (!plain) {
    return null;
  }
  return plain.length > MAX_ITEM_NAME ? `${plain.slice(0, MAX_ITEM_NAME - 1).trimEnd()}…` : plain;
}

function isRawId(
  candidate: string,
  ids: { sourceKey: string; sourceId: string; targetId: string },
  type: string,
): boolean {
  if (candidate === ids.sourceKey || candidate === ids.sourceId || candidate === ids.targetId) {
    return true;
  }
  return type === "chat" && /^agent:/i.test(candidate);
}

function nonIdName(
  value: unknown,
  ids: { sourceKey: string; sourceId: string; targetId: string },
  type: string,
): string | null {
  const cleaned = cleanDisplayName(value);
  if (!cleaned || isRawId(cleaned, ids, type)) {
    return null;
  }
  return cleaned;
}

function splitSourceKey(sourceKey: string): { type: string; sourceId: string } {
  const colon = sourceKey.indexOf(":");
  return colon < 0
    ? { type: sourceKey, sourceId: "" }
    : { type: sourceKey.slice(0, colon), sourceId: sourceKey.slice(colon + 1) };
}

function displayNameForEntity(
  entry: { type: string; sourceKey: string; sourceId: string; targetId: string },
  diffItem: EntityDiff | undefined,
  lookups: Required<LeftOutLookups>,
): string {
  const { type } = entry;
  if (type === "chat") {
    // Never substitute the target Arc's live chat title for a colliding chat
    // from the backup: the backup's chat is what was left out.
    return (
      nonIdName(diffItem?.chatTitle, entry, type) ?? nonIdName(diffItem?.name, entry, type) ?? FALLBACK_BY_TYPE.chat
    );
  }
  if (type === "workspace") {
    return (
      nonIdName(diffItem?.name, entry, type) ??
      nonIdName(lookups.liveWorkspaceName(entry.targetId), entry, type) ??
      FALLBACK_BY_TYPE.workspace
    );
  }
  return nonIdName(diffItem?.name, entry, type) ?? FALLBACK_BY_TYPE[type] ?? "an item";
}

function resolveLookups(lookups?: LeftOutLookups): Required<LeftOutLookups> {
  return {
    isEngramWorkspace: lookups?.isEngramWorkspace ?? defaultIsEngramWorkspace,
    liveWorkspaceName: lookups?.liveWorkspaceName ?? defaultLiveWorkspaceName,
    hasApplier: lookups?.hasApplier ?? defaultHasApplier,
  };
}

/** An empty full-restore left-out summary: every item in the backup was restored. */
export function emptyFullRestoreLeftOut(): FullRestoreLeftOut {
  return {
    engram: { names: [], total: 0 },
    collidingChats: { names: [], total: 0 },
    alreadyHere: { names: [], total: 0 },
    missingDep: { names: [], total: 0 },
    other: { items: [], total: 0 },
  };
}

/** True when at least one non-instance item in a full backup was not restored. */
export function hasFullRestoreLeftOut(leftOut: FullRestoreLeftOut | null | undefined): boolean {
  return countFullRestoreLeftOut(leftOut) > 0;
}

/**
 * Classifies every non-instance item a full restore leaves out or does not
 * restore into disjoint groups:
 *   - `engram`: Engram and/or its workspace kept (`keep`)
 *   - `collidingChats`: backup chats not restored because this Arc already had
 *     a chat in their place (`keep` on `chat:*`, e.g. the asking chat)
 *   - `alreadyHere`: other non-Engram items kept as they are here (`keep`)
 *   - `missingDep`: items skipped (`skip`) because a dependency is missing
 *   - `other`: preview `itemProblems` (carrying their preview problem code),
 *     other planned skips (e.g. unwritable agent id), entities with no applier,
 *     and items whose applier returned `wrote = false` (no invented reason)
 */
export function resolveFullRestoreLeftOut(params: {
  entities: readonly LeftOutEntity[];
  diff: readonly EntityDiff[];
  itemProblems?: readonly PreviewItemProblem[];
  unwrittenKeys?: readonly string[];
  lookups?: LeftOutLookups;
}): FullRestoreLeftOut {
  const lookups = resolveLookups(params.lookups);
  const diffByKey = new Map(params.diff.map((item) => [`${item.type}:${item.id}`, item]));
  let hasEngramAgent = false;
  let engramWorkspaceCount = 0;
  const collidingChats: string[] = [];
  const alreadyHere: string[] = [];
  const missingDep: string[] = [];
  const other: RestoreUnrestoredItem[] = [];
  const seenKeys = new Set<string>();

  for (const entity of params.entities) {
    const { type, sourceId } = splitSourceKey(entity.sourceKey);
    if (type === INSTANCE_ENTITY_TYPE) {
      continue;
    }
    const entry = { type, sourceKey: entity.sourceKey, sourceId, targetId: entity.targetId };
    const diffItem = diffByKey.get(entity.sourceKey);
    if (entity.operation === "keep") {
      seenKeys.add(entity.sourceKey);
      if (type === "agent" && normalizeAgentId(entity.targetId) === ENGRAM_AGENT_ID) {
        hasEngramAgent = true;
      } else if (type === "workspace" && lookups.isEngramWorkspace(entity.targetId)) {
        engramWorkspaceCount += 1;
      } else if (type === "chat") {
        collidingChats.push(displayNameForEntity(entry, diffItem, lookups));
      } else {
        alreadyHere.push(displayNameForEntity(entry, diffItem, lookups));
      }
      continue;
    }
    if (entity.operation === "skip") {
      seenKeys.add(entity.sourceKey);
      const name = displayNameForEntity(entry, diffItem, lookups);
      const unwritableAgent = type === "agent" && !isWritableAgentId(entity.targetId);
      if (!unwritableAgent && diffItem?.action === "missing_dep") {
        missingDep.push(name);
      } else {
        other.push({ name });
      }
      continue;
    }
    if (!lookups.hasApplier(type)) {
      seenKeys.add(entity.sourceKey);
      other.push({ name: displayNameForEntity(entry, diffItem, lookups) });
    }
  }

  for (const problem of params.itemProblems ?? []) {
    if (problem.type === INSTANCE_ENTITY_TYPE) {
      continue;
    }
    const key = `${problem.type}:${problem.id}`;
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    const ids = { sourceKey: key, sourceId: problem.id, targetId: problem.id };
    const name = nonIdName(problem.name, ids, problem.type) ?? FALLBACK_BY_TYPE[problem.type] ?? "an item";
    other.push({ name, problem: problem.problem });
  }

  for (const key of params.unwrittenKeys ?? []) {
    const { type, sourceId } = splitSourceKey(key);
    if (type === INSTANCE_ENTITY_TYPE || seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    const diffItem = diffByKey.get(key);
    other.push({
      name: displayNameForEntity({ type, sourceKey: key, sourceId, targetId: sourceId }, diffItem, lookups),
    });
  }

  const engram: string[] = [];
  if (hasEngramAgent) {
    engram.push("Engram");
  }
  for (let i = 0; i < engramWorkspaceCount; i += 1) {
    engram.push(hasEngramAgent ? "its workspace" : "Engram's workspace");
  }

  return {
    engram: { names: engram.slice(0, MAX_KEPT_ITEMS_STORED), total: engram.length },
    collidingChats: { names: collidingChats.slice(0, MAX_KEPT_ITEMS_STORED), total: collidingChats.length },
    alreadyHere: { names: alreadyHere.slice(0, MAX_KEPT_ITEMS_STORED), total: alreadyHere.length },
    missingDep: { names: missingDep.slice(0, MAX_KEPT_ITEMS_STORED), total: missingDep.length },
    other: { items: other.slice(0, MAX_KEPT_ITEMS_STORED), total: other.length },
  };
}

/** Appends items whose applier returned `wrote = false` to an existing left-out summary. */
export function appendUnwrittenLeftOut(
  base: FullRestoreLeftOut,
  unwrittenKeys: readonly string[],
  diff: readonly EntityDiff[],
  lookups?: LeftOutLookups,
): FullRestoreLeftOut {
  if (unwrittenKeys.length === 0) {
    return base;
  }
  const resolved = resolveLookups(lookups);
  const diffByKey = new Map(diff.map((item) => [`${item.type}:${item.id}`, item]));
  const extra: RestoreUnrestoredItem[] = [];
  for (const key of unwrittenKeys) {
    const { type, sourceId } = splitSourceKey(key);
    if (type === INSTANCE_ENTITY_TYPE) {
      continue;
    }
    const diffItem = diffByKey.get(key);
    extra.push({
      name: displayNameForEntity({ type, sourceKey: key, sourceId, targetId: sourceId }, diffItem, resolved),
    });
  }
  if (extra.length === 0) {
    return base;
  }
  const combined = [...base.other.items, ...extra];
  return {
    ...base,
    other: {
      items: combined.slice(0, MAX_KEPT_ITEMS_STORED),
      total: base.other.total + extra.length,
    },
  };
}
