/**
 * Pure classification and read-only count helpers for back-stamping pre-origin
 * orchestration jobs (`jobs.origin = 'operator'`) during
 * `2026-12-07-automation-owner-origin`.
 *
 * WHY (Arc lead ruling, 8 Dec 2026, under Frank's "every existing automation
 * gets the flag once" rule):
 * Jobs created before origin stamping (13 Nov) carry `origin = NULL`. Under
 * T-1207's dispatch gate, resuming or running them would read their coordinator
 * and worker turns as outside and refuse `task_spawn_worker` and `exec`.
 *
 * SAFETY BOUNDARIES:
 * - Stamps ONLY rows with `origin IS NULL` (or empty) and no `operatorDeviceDenial`
 *   whose `createdBySession` is an inside session of a local agent.
 * - Excludes and counts:
 *   - jobs with no `createdBySession`;
 *   - jobs with `operatorDeviceDenial`;
 *   - jobs whose `createdBySession` has an external-channel, contact, group,
 *     remote, voice, or hosted session key shape (judged strictly by colon-delimited
 *     key shape, never by substring, so e.g. `agent:main:compile-cat-whatsapp-ping-...`
 *     stays recognized as `main`'s own inside session), or whose creator agent is not
 *     local (`resolveAgentLocalResourcePrincipal !== "local"`), or whose creator
 *     session row explicitly records an outside origin.
 * - Never overwrites an existing `origin` (operator or outside).
 */

import type { DatabaseSync } from "node:sqlite";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { deriveSessionChatType, isA2aSessionKeyShape, parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isDeliverableMessageChannel,
  normalizeMessageChannel,
} from "../../utils/message-channel.js";

export type JobOwnerUpgradeRow = {
  id: string;
  origin?: string | null;
  createdBySession?: string | null;
  operatorDeviceDenial?: string | null;
};

export type JobOwnerUpgradeOptions = {
  /** Whether `agentId` is a local, non-sandboxed, non-remote agent (`resolveAgentLocalResourcePrincipal === "local"`). */
  isLocalAgent?: (agentId: string) => boolean;
  /** Whether `sessionKey` is a hosted A2A session (`resolveA2aHostedTurn`). */
  isHostedSession?: (sessionKey: string) => boolean;
  /** Optional explicit recorded origin on the creator session row; outside recorded origin excludes the job. */
  creatorSessionOrigin?: (sessionKey: string) => MessageOrigin | undefined;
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

/**
 * Exact first-segment names after `agent:<agentId>:` that identify external channels,
 * extension channels, contacts, voice calls, webhooks, or remote/A2A conversations.
 * Compared against the exact colon-delimited segment, NEVER as a substring.
 */
const EXTERNAL_CREATOR_FIRST_SEGMENTS: ReadonlySet<string> = new Set([
  "a2a",
  "bluebubbles",
  "channel",
  "contact",
  "email",
  "feishu",
  "group",
  "hook",
  "matrix",
  "mattermost",
  "msteams",
  "nextcloud-talk",
  "nostr",
  "phone",
  "remote",
  "sms",
  "synology-chat",
  "tlon",
  "twitch",
  "voice",
  "webhook",
  "zalo",
  "zalouser",
]);

/**
 * Pure key-shape check (strictly by colon-delimited segments, never by substring):
 * true when `sessionKey` has the shape of an external channel conversation, contact,
 * group, voice call, ACP external-channel binding, remote/A2A chat, shared `main`
 * (when `dmScope === "main"`), or malformed/unscoped key.
 *
 * Deliberately returns false for local inside sessions such as `agent:main:main`
 * (when `dmScope !== "main"`), `agent:main:aa:<uuid>`, `agent:main:webchat:<uuid>`,
 * `agent:main:subagent:<id>`, `agent:main:acp:<uuid>`, `agent:main:cron:<id>:run:<r>`,
 * and named internal sessions like `agent:main:compile-cat-whatsapp-ping-...`.
 */
export function isExternalOrContactJobCreatorKeyShape(sessionKey: string, dmScope?: string): boolean {
  const trimmed = sessionKey.trim();
  const parsed = parseAgentSessionKey(trimmed);
  if (!parsed?.agentId || !parsed.rest) {
    return true;
  }
  if (isA2aSessionKeyShape(trimmed)) {
    return true;
  }
  const chatType = deriveSessionChatType(trimmed);
  if (chatType === "direct" || chatType === "group" || chatType === "channel") {
    return true;
  }
  const segments = parsed.rest.split(":");
  const firstSegment = segments[0] ?? "";
  if (!firstSegment) {
    return true;
  }
  if (parsed.rest === "main" && dmScope === "main") {
    return true;
  }
  if (firstSegment === "acp" && segments[1] === "binding") {
    return true;
  }
  if (EXTERNAL_CREATOR_FIRST_SEGMENTS.has(firstSegment)) {
    return true;
  }
  const normalizedChannel = normalizeMessageChannel(firstSegment);
  if (
    normalizedChannel !== undefined &&
    normalizedChannel !== INTERNAL_MESSAGE_CHANNEL &&
    isDeliverableMessageChannel(normalizedChannel)
  ) {
    return true;
  }
  return false;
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
  if (isExternalOrContactJobCreatorKeyShape(creator, options.dmScope)) {
    return { action: "excluded-outside-creator" };
  }
  const parsed = parseAgentSessionKey(creator);
  if (!parsed?.agentId) {
    return { action: "excluded-outside-creator" };
  }
  if (options.isHostedSession?.(creator) === true) {
    return { action: "excluded-outside-creator" };
  }
  if (options.isLocalAgent !== undefined && !options.isLocalAgent(parsed.agentId)) {
    return { action: "excluded-outside-creator" };
  }
  const recordedOrigin = options.creatorSessionOrigin?.(creator);
  if (recordedOrigin !== undefined && recordedOrigin !== "operator") {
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
