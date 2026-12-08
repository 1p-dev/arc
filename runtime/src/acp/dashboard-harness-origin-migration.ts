/**
 * Pure classification and upgrade helpers for back-stamping existing
 * dashboard-opened harness session rows (`agent:<id>:acp:<uuid>`) with
 * `messageOrigin: "operator"` during `2026-12-07-automation-owner-origin`.
 *
 * WHY (T-1208, Mai ruling 8 Dec 2026):
 * Before `agents/agent-harness/open-chat.ts` recorded `messageOrigin: "operator"`
 * on newly opened dashboard harness chats, those rows had no starter and no
 * recorded origin. Under T-1207's dispatch gate, `sessionTurnUseContext` reads
 * unrecorded harness rows as outside, depriving them of non-allowlisted agent
 * tools between turns.
 *
 * SAFETY BOUNDARIES:
 * - Only plain `agent:<id>:acp:<uuid>` keys (never `:acp:binding:...`,
 *   `:acp:settings`, `:acp:new`, `:acp:start`, or any subkey).
 * - Only rows with `entry.acp` and not `entry.harnessSubagent`.
 * - Only local, non-hosted, non-sandboxed agents and non-hosted sessions.
 * - Never external-channel or shared (`group`/`channel`) rows.
 * - Never rows with a starter/lineage (`leadKeyOf`, `starterKeyOf`,
 *   `isMadeByAgentWork`, `startedBy`, or `spawnDepth > 0`).
 * - Never overwrites an existing `messageOrigin` or legacy `operatorDeviceDenial`.
 * - Adds ONLY `messageOrigin: "operator"`; every other field, including
 *   `updatedAt`, stays untouched.
 */

import type { SessionEntry } from "../config/sessions/types.js";
import { ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID } from "../projects/types.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { isA2aSessionKeyShape, parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { isMadeByAgentWork, leadKeyOf, starterKeyOf } from "../sessions/session-lineage.js";
import { originOfSessionRow } from "../sessions/session-origin.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel.js";

const PLAIN_ACP_UUID_REST = /^acp:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DashboardHarnessOriginUpgradeOptions = {
  /** Whether `agentId` is a local, non-sandboxed, non-remote agent (`resolveAgentLocalResourcePrincipal === "local"`). */
  isLocalAgent?: (agentId: string) => boolean;
  /** Whether `sessionKey` is a hosted A2A session (`resolveA2aHostedTurn`). */
  isHostedSession?: (sessionKey: string) => boolean;
};

export type DashboardHarnessOriginUpgradeVerdict =
  | { action: "promote" }
  | { action: "already-operator" }
  | { action: "has-other-origin"; origin: MessageOrigin }
  | { action: "has-starter" }
  | { action: "not-dashboard-key" }
  | { action: "external-channel" }
  | { action: "non-local-or-hosted" }
  | { action: "not-acp-row" };

export type DashboardHarnessOriginUpgradeSummary = {
  totalAcpRows: number;
  promoted: number;
  alreadyOperator: number;
  hasOtherOrigin: number;
  hasStarter: number;
  notDashboardKey: number;
  externalChannel: number;
  nonLocalOrHosted: number;
  promotedKeys: string[];
};

/**
 * True only for plain `agent:<agentId>:acp:<uuid>` keys for ordinary/harness agents.
 * Excludes `:acp:binding:<channel>:<account>:<hash>`, `:acp:settings`, `:acp:new`,
 * `:acp:start`, subkeys (`:subagent:`, `:thread:`), and reserved system agents.
 */
export function isPlainUuidAcpSessionKey(sessionKey: string): boolean {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed?.agentId) {
    return false;
  }
  if (parsed.agentId === ENGRAM_AGENT_ID || parsed.agentId === PASSTHROUGH_AGENT_ID) {
    return false;
  }
  return PLAIN_ACP_UUID_REST.test(parsed.rest);
}

function isNonWebchatChannel(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 && trimmed !== INTERNAL_MESSAGE_CHANNEL;
}

function hasExternalChannelOrSharedChat(entry: SessionEntry): boolean {
  if (entry.chatType === "group" || entry.chatType === "channel") {
    return true;
  }
  if (entry.origin?.chatType === "group" || entry.origin?.chatType === "channel") {
    return true;
  }
  if (
    isNonWebchatChannel(entry.channel) ||
    isNonWebchatChannel(entry.lastChannel) ||
    isNonWebchatChannel(entry.origin?.provider) ||
    isNonWebchatChannel(entry.origin?.surface) ||
    isNonWebchatChannel(entry.deliveryContext?.channel)
  ) {
    return true;
  }
  return false;
}

function hasStarterOrLineage(entry: SessionEntry): boolean {
  if (leadKeyOf(entry) !== null || starterKeyOf(entry) !== null || isMadeByAgentWork(entry)) {
    return true;
  }
  if (typeof entry.startedBy === "string" && entry.startedBy.trim().length > 0) {
    return true;
  }
  if (typeof entry.spawnDepth === "number" && Number.isFinite(entry.spawnDepth) && entry.spawnDepth > 0) {
    return true;
  }
  return false;
}

/** Classify one ACP session row for the one-time dashboard-harness origin back-stamp. */
export function classifyDashboardHarnessRowForOwnerUpgrade(
  sessionKey: string,
  entry: SessionEntry | undefined,
  options: DashboardHarnessOriginUpgradeOptions = {},
): DashboardHarnessOriginUpgradeVerdict {
  if (!entry?.acp || entry.harnessSubagent) {
    return { action: "not-acp-row" };
  }
  const existingOrigin = originOfSessionRow(sessionKey, entry);
  if (existingOrigin === "operator") {
    return { action: "already-operator" };
  }
  if (existingOrigin !== undefined) {
    return { action: "has-other-origin", origin: existingOrigin };
  }
  if (!isPlainUuidAcpSessionKey(sessionKey)) {
    return { action: "not-dashboard-key" };
  }
  if (hasStarterOrLineage(entry)) {
    return { action: "has-starter" };
  }
  const parsed = parseAgentSessionKey(sessionKey);
  if (
    !parsed?.agentId ||
    isA2aSessionKeyShape(sessionKey) ||
    options.isHostedSession?.(sessionKey) === true ||
    (options.isLocalAgent !== undefined && !options.isLocalAgent(parsed.agentId))
  ) {
    return { action: "non-local-or-hosted" };
  }
  if (hasExternalChannelOrSharedChat(entry)) {
    return { action: "external-channel" };
  }
  return { action: "promote" };
}

/** Count ACP session rows by classification without mutating anything. */
export function summarizeDashboardHarnessRowsForOwnerUpgrade(
  rows: ReadonlyArray<{ sessionKey: string; entry: SessionEntry }>,
  options: DashboardHarnessOriginUpgradeOptions = {},
): DashboardHarnessOriginUpgradeSummary {
  const summary: DashboardHarnessOriginUpgradeSummary = {
    totalAcpRows: 0,
    promoted: 0,
    alreadyOperator: 0,
    hasOtherOrigin: 0,
    hasStarter: 0,
    notDashboardKey: 0,
    externalChannel: 0,
    nonLocalOrHosted: 0,
    promotedKeys: [],
  };
  for (const row of rows) {
    const verdict = classifyDashboardHarnessRowForOwnerUpgrade(row.sessionKey, row.entry, options);
    if (verdict.action === "not-acp-row") {
      continue;
    }
    summary.totalAcpRows += 1;
    switch (verdict.action) {
      case "promote":
        summary.promoted += 1;
        summary.promotedKeys.push(row.sessionKey);
        break;
      case "already-operator":
        summary.alreadyOperator += 1;
        break;
      case "has-other-origin":
        summary.hasOtherOrigin += 1;
        break;
      case "has-starter":
        summary.hasStarter += 1;
        break;
      case "not-dashboard-key":
        summary.notDashboardKey += 1;
        break;
      case "external-channel":
        summary.externalChannel += 1;
        break;
      case "non-local-or-hosted":
        summary.nonLocalOrHosted += 1;
        break;
    }
  }
  return summary;
}

/** Pure shallow clone adding only `messageOrigin: "operator"`; every other field stays intact. */
export function withDashboardHarnessOperatorOrigin(entry: SessionEntry): SessionEntry {
  return { ...entry, messageOrigin: "operator" };
}
