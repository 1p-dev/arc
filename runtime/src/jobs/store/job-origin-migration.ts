/**
 * Pure allowlist classification and read-only count helpers for back-stamping
 * pre-origin orchestration jobs (`jobs.origin = 'operator'`) during
 * `2026-12-07-automation-owner-origin`.
 *
 * WHY (Arc lead ruling + Ada review on #1081, 8 Dec 2026):
 * Jobs created before origin stamping (13 Nov) carry `origin = NULL`. Under
 * T-1207's dispatch gate, resuming or running them would read their coordinator
 * and worker turns as outside and refuse `task_spawn_worker` and `exec`.
 *
 * SAFETY BOUNDARIES (strict allowlist — fail closed):
 * Promotes ONLY rows with `origin IS NULL` (or empty) and no `operatorDeviceDenial`
 * whose `createdBySession` is positively the operator's:
 * 1. The creator session row records `messageOrigin: "operator"` (and no outside
 *    origin / legacy `operatorDeviceDenial`); OR
 * 2. The creator is an unrecorded operator dashboard session
 *    (`main` / `aa:*` / `webchat:*`, local non-sandboxed non-remote agent, not
 *    hosted/A2A, not agent-created, and `main` excluded when `dmScope === "main"` —
 *    the exact same rule as `isUnrecordedOperatorDashboardSession`); OR
 * 3. The creator is agent-made and walking its lineage (`starterKeyOf` / `leadKeyOf`)
 *    to the top reaches a session passing (1) or (2), with no outside origin along
 *    the chain.
 *
 * Everything else (external-channel/contact/group/remote/voice/hosted creators,
 * API turns like `openai-user:*`, unattributed test/probe keys, agent-made creators
 * with missing or outside lineage roots, missing `createdBySession`, and any row
 * with `operatorDeviceDenial`) stays NULL (outside) and is counted as excluded.
 * Never overwrites an existing `origin`.
 */

import type { DatabaseSync } from "node:sqlite";
import type { SessionEntry } from "../../config/sessions/types.js";
import { isA2aSessionKeyShape, parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { leadKeyOf, MAX_LINEAGE_DEPTH, starterKeyOf } from "../../sessions/session-lineage.js";
import { agentCreatedSessionRow, originOfSessionRow } from "../../sessions/session-origin.js";

export type JobOwnerUpgradeRow = {
  id: string;
  origin?: string | null;
  createdBySession?: string | null;
  operatorDeviceDenial?: string | null;
};

export type JobOwnerUpgradeOptions = {
  /** Read a session's row (for recorded origin, agent-created check, and lineage walk). */
  readSessionEntry?: (sessionKey: string) => SessionEntry | Record<string, unknown> | undefined;
  /** Whether `agentId` is a local, non-sandboxed, non-remote agent (`resolveAgentLocalResourcePrincipal === "local"`). */
  isLocalAgent?: (agentId: string) => boolean;
  /** Whether `sessionKey` is a hosted A2A session (`resolveA2aHostedTurn`). */
  isHostedSession?: (sessionKey: string) => boolean;
  /** `cfg.session?.dmScope`: when `"main"`, `agent:<id>:main` is shared with contacts and excluded. */
  dmScope?: string;
};

export type JobOwnerUpgradeVerdict =
  | { action: "promote" }
  | { action: "already-operator" }
  | { action: "already-outside-origin"; origin: string }
  | { action: "excluded-missing-creator" }
  | { action: "excluded-legacy-denial" }
  | { action: "excluded-outside-creator" };

export type JobOwnerUpgradeSummary = {
  total: number;
  promoted: number;
  alreadyOperator: number;
  alreadyOutsideOrigin: number;
  excluded: number;
  excludedMissingCreator: number;
  excludedLegacyDenial: number;
  excludedOutsideCreator: number;
  promotedIds: string[];
};

const MAX_CREATOR_LINEAGE_HOPS = MAX_LINEAGE_DEPTH + 4;

function isOperatorDashboardWebchatRest(rest: string): boolean {
  return rest === "main" || rest.startsWith("aa:") || rest.startsWith("dashboard:") || rest.startsWith("webchat:");
}

function isUnrecordedOperatorDashboardCreator(
  sessionKey: string,
  entry: Record<string, unknown> | undefined,
  options: JobOwnerUpgradeOptions,
): boolean {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed?.agentId || !parsed.rest) {
    return false;
  }
  const rest = parsed.rest.toLowerCase();
  if (!isOperatorDashboardWebchatRest(rest)) {
    return false;
  }
  if (isA2aSessionKeyShape(sessionKey) || options.isHostedSession?.(sessionKey) === true) {
    return false;
  }
  if (options.isLocalAgent !== undefined && !options.isLocalAgent(parsed.agentId)) {
    return false;
  }
  if (rest === "main" && options.dmScope === "main") {
    return false;
  }
  if (typeof entry?.startedBy === "string" && entry.startedBy.trim().length > 0) {
    return false;
  }
  return !agentCreatedSessionRow(sessionKey, entry);
}

function isPositiveOperatorChain(
  startSessionKey: string,
  options: JobOwnerUpgradeOptions,
  visited: Set<string>,
  depth: number,
): boolean {
  const key = startSessionKey.trim();
  const normalized = key.toLowerCase();
  if (!key || depth > MAX_CREATOR_LINEAGE_HOPS || visited.has(normalized)) {
    return false;
  }
  visited.add(normalized);

  const parsed = parseAgentSessionKey(key);
  if (!parsed?.agentId) {
    return false;
  }
  if (isA2aSessionKeyShape(key) || options.isHostedSession?.(key) === true) {
    return false;
  }
  if (options.isLocalAgent !== undefined && !options.isLocalAgent(parsed.agentId)) {
    return false;
  }

  const entry = options.readSessionEntry?.(key) as Record<string, unknown> | undefined;
  const recordedOrigin = originOfSessionRow(key, entry);
  if (recordedOrigin === "operator") {
    return true;
  }
  if (recordedOrigin !== undefined) {
    return false;
  }

  if (isUnrecordedOperatorDashboardCreator(key, entry, options)) {
    return true;
  }

  if (!agentCreatedSessionRow(key, entry)) {
    return false;
  }

  const lineageEntry = entry as Partial<SessionEntry> | undefined;
  const starter = starterKeyOf(lineageEntry);
  const lead = leadKeyOf(lineageEntry);
  if (!starter && !lead) {
    return false;
  }
  if (starter && lead && starter.toLowerCase() !== lead.toLowerCase()) {
    return (
      isPositiveOperatorChain(starter, options, new Set(visited), depth + 1) &&
      isPositiveOperatorChain(lead, options, new Set(visited), depth + 1)
    );
  }
  const parent = starter ?? lead;
  return parent ? isPositiveOperatorChain(parent, options, visited, depth + 1) : false;
}

/**
 * Pure allowlist predicate: true ONLY when `sessionKey` is positively the operator's
 * (recorded `messageOrigin: "operator"`, an unrecorded operator dashboard webchat
 * session `main`/`aa:*`/`webchat:*` on a local non-hosted agent, or an agent-made
 * session whose lineage chain via `starterKeyOf`/`leadKeyOf` terminates at one).
 */
export function isPositiveOperatorJobCreatorSession(sessionKey: string, options: JobOwnerUpgradeOptions = {}): boolean {
  return isPositiveOperatorChain(sessionKey, options, new Set<string>(), 0);
}

/** Classify one `jobs` row for the one-time owner-origin upgrade migration. */
export function classifyJobForOwnerUpgrade(
  row: JobOwnerUpgradeRow,
  options: JobOwnerUpgradeOptions = {},
): JobOwnerUpgradeVerdict {
  const existingOrigin = row.origin?.trim();
  if (existingOrigin) {
    return existingOrigin === "operator"
      ? { action: "already-operator" }
      : { action: "already-outside-origin", origin: existingOrigin };
  }
  if (row.operatorDeviceDenial?.trim()) {
    return { action: "excluded-legacy-denial" };
  }
  const creator = row.createdBySession?.trim();
  if (!creator) {
    return { action: "excluded-missing-creator" };
  }
  if (!isPositiveOperatorJobCreatorSession(creator, options)) {
    return { action: "excluded-outside-creator" };
  }
  return { action: "promote" };
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName) as
    | { ok?: unknown }
    | undefined;
  return row?.ok === 1;
}

function tableColumns(db: DatabaseSync, tableName: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: unknown }>;
  const cols = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === "string") {
      cols.add(row.name);
    }
  }
  return cols;
}

/** Strictly read-only classification summary over `orchestration.db`'s `jobs` table. */
export function countJobsForOwnerUpgrade(
  db: DatabaseSync,
  options: JobOwnerUpgradeOptions = {},
): JobOwnerUpgradeSummary {
  const summary: JobOwnerUpgradeSummary = {
    total: 0,
    promoted: 0,
    alreadyOperator: 0,
    alreadyOutsideOrigin: 0,
    excluded: 0,
    excludedMissingCreator: 0,
    excludedLegacyDenial: 0,
    excludedOutsideCreator: 0,
    promotedIds: [],
  };
  if (!tableExists(db, "jobs")) {
    return summary;
  }
  const cols = tableColumns(db, "jobs");
  const selectOrigin = cols.has("origin") ? "origin" : "NULL AS origin";
  const selectCreator = cols.has("createdBySession") ? "createdBySession" : "NULL AS createdBySession";
  const selectDenial = cols.has("operatorDeviceDenial") ? "operatorDeviceDenial" : "NULL AS operatorDeviceDenial";
  const rows = db
    .prepare(`SELECT id, ${selectOrigin}, ${selectCreator}, ${selectDenial} FROM jobs ORDER BY createdAt ASC, id ASC`)
    .all() as Array<{
    id?: unknown;
    origin?: string | null;
    createdBySession?: string | null;
    operatorDeviceDenial?: string | null;
  }>;
  for (const raw of rows) {
    if (typeof raw.id !== "string" || !raw.id) {
      continue;
    }
    summary.total += 1;
    const verdict = classifyJobForOwnerUpgrade(
      {
        id: raw.id,
        origin: raw.origin,
        createdBySession: raw.createdBySession,
        operatorDeviceDenial: raw.operatorDeviceDenial,
      },
      options,
    );
    switch (verdict.action) {
      case "promote":
        summary.promoted += 1;
        summary.promotedIds.push(raw.id);
        break;
      case "already-operator":
        summary.alreadyOperator += 1;
        break;
      case "already-outside-origin":
        summary.alreadyOutsideOrigin += 1;
        break;
      case "excluded-missing-creator":
        summary.excluded += 1;
        summary.excludedMissingCreator += 1;
        break;
      case "excluded-legacy-denial":
        summary.excluded += 1;
        summary.excludedLegacyDenial += 1;
        break;
      case "excluded-outside-creator":
        summary.excluded += 1;
        summary.excludedOutsideCreator += 1;
        break;
    }
  }
  return summary;
}
