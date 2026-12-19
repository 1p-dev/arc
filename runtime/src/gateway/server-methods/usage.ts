import fs from "node:fs";
import { readStoredAccounts } from "../../agents/auth-profiles/accounts.js";
import { loadAuthProfileStoreForRuntime } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { reconcileProviderUsageCooldowns } from "../../agents/cooldown/reconcile.js";
import { harnessSignIns } from "../../agents/harnesses/sign-in.js";
import type { OwnSignInUsageEntry } from "../../agents/harnesses/types.js";
import { authProfileDisplayName } from "../../canon/account-name.js";
import { isAccountUsable, resolveAccountAvailability } from "../../canon/availability.js";
import { loadConfig } from "../../config/config.js";
import { resolveSessionFilePath, resolveSessionFilePathOptions } from "../../config/sessions/paths.js";
import { findSessionEntriesBySessionIds } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { loadProviderUsageSummaryCached } from "../../infra/provider-usage.js";
import type { ProviderUsageAccountStatus, ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import type {
  CostUsageSummary,
  CostUsageTotals,
  SessionDailyModelUsage,
  SessionMessageCounts,
  SessionModelUsage,
} from "../../infra/session-cost-usage.js";
import {
  loadSessionCostSummary,
  loadSessionUsageTimeSeries,
  discoverAllSessions,
  resolveExistingUsageSessionFile,
  type DiscoveredSession,
} from "../../infra/session-cost-usage.js";
import { DEFAULT_PROJECT_ID, listProjectIdsForEntities } from "../../projects/store.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { buildUsageAggregateTail, mergeUsageDailyLatency, mergeUsageLatency } from "../../shared/usage-aggregates.js";
import type { SessionUsageEntry, SessionsUsageAggregates, SessionsUsageResult } from "../../shared/usage-types.js";
import { listApiKeys } from "../api-keys-store.js";
import { getClientUsageStats } from "../client-usage-store.js";
import { createMachineQuotaRunnerDeps, refreshAllOwnSignInMachineQuotas } from "../harness-pool/machine-quota.js";
import { ErrorCodes, errorShape, formatValidationErrors, validateSessionsUsageParams } from "../protocol/index.js";
import { isAuthoritativeRouterOperator } from "../router-panel/rpc.js";
import {
  findSessionEntriesByCanonicalKey,
  listAgentsForGateway,
  loadSessionEntry,
  resolveGatewaySessionStoreTargets,
} from "../session-utils.js";
import { canonicalizeSessionKeyForAgent } from "../session-utils.lookup.js";
import {
  listUsageEvents,
  listUsageRollups,
  meteringChangedAt,
  summariseCostUsageRollups,
  usageDay,
  USAGE_LOG_MAX_LIMIT,
  type UsageRollupRow,
} from "../usage-db/store.js";
import type { GatewayClient, GatewayRequestHandlers, RespondFn } from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;

const USAGE_STATUS_STORE_READ_OPTIONS = {
  readOnly: true,
  allowKeychainPrompt: false,
  mode: "canonical-no-external-sync",
} as const;

type UsageStatusRow = ProviderUsageSnapshot | OwnSignInUsageEntry;

function nonEmptyLabel(value: string | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function isBlockedByUsageWindows(
  row: Pick<ProviderUsageSnapshot, "windows" | "extraUsage" | "limitsReached">,
): boolean {
  if (row.extraUsage?.canServe === true) {
    return false;
  }
  if (row.limitsReached && row.limitsReached.length > 0) {
    return true;
  }
  let accountWideBlocked = false;
  let hasAccountWideWindow = false;
  const groupBlocked = new Map<string, boolean>();
  for (const window of row.windows) {
    const atLimit = window.usedPercent >= 100 || window.blocked === true;
    if (window.accountWide === false) {
      const group = window.label.split(" · ")[0] ?? window.label;
      groupBlocked.set(group, (groupBlocked.get(group) ?? false) || atLimit);
      continue;
    }
    hasAccountWideWindow = true;
    if (atLimit) {
      accountWideBlocked = true;
    }
  }
  const allGroupsBlocked =
    !hasAccountWideWindow && groupBlocked.size > 0 && [...groupBlocked.values()].every((isBlocked) => isBlocked);
  return accountWideBlocked || allGroupsBlocked;
}

function resolveUsageStatusAccountLabel(
  row: UsageStatusRow,
  store: AuthProfileStore | undefined,
  storedAccounts: ReturnType<typeof readStoredAccounts>,
): string | undefined {
  const existing = nonEmptyLabel(row.accountLabel);
  if (existing) {
    return existing;
  }
  const signIn = "signIn" in row ? row.signIn : undefined;
  const profile = row.profileId ? store?.profiles?.[row.profileId] : undefined;
  const profileDisplayName = nonEmptyLabel(signIn?.customName) ?? authProfileDisplayName(profile);
  if (profileDisplayName) {
    return profileDisplayName;
  }
  if (signIn) {
    // `withSignInEmailsFor` has already gated `signIn.email` for this caller; never read `profile.email` from disk here.
    const signInEmail = nonEmptyLabel(signIn.email);
    if (signInEmail) {
      return signInEmail;
    }
    const computerName = nonEmptyLabel(signIn.computerName);
    if (computerName) {
      return signIn.home ? `${computerName} (~/${signIn.home})` : computerName;
    }
    return nonEmptyLabel(row.displayName);
  }
  if (profile && !isVirtualAccountCredential(profile)) {
    const storedAccount = row.profileId ? storedAccounts[row.profileId] : undefined;
    const storedEmailOrName =
      nonEmptyLabel(storedAccount?.email) ??
      nonEmptyLabel(storedAccount?.name) ??
      (profile.type === "oauth" || profile.type === "token" || profile.type === "api_key"
        ? nonEmptyLabel(profile.email)
        : undefined);
    if (storedEmailOrName) {
      return storedEmailOrName;
    }
  }
  return nonEmptyLabel(row.displayName);
}

function resolveUsageStatusAccountStatus(
  row: UsageStatusRow,
  store: AuthProfileStore | undefined,
  now: number,
): ProviderUsageAccountStatus {
  if (row.status) {
    return row.status;
  }
  const signIn = "signIn" in row ? row.signIn : undefined;
  if (signIn?.status === "expired") {
    return "needs-sign-in";
  }
  if (signIn?.status === "needs-verifying") {
    return "blocked";
  }
  if (!row.refreshIssue && row.error?.trim()) {
    if (
      row.error === "Signed out" ||
      row.issue?.reason === "auth_permanent" ||
      row.issue?.reason === "session_expired"
    ) {
      return "needs-sign-in";
    }
    return "error";
  }
  if (row.resting && row.resting.until > now) {
    return "blocked";
  }
  if (row.externalCooldown && row.externalCooldown.until > now) {
    return "blocked";
  }
  if (row.profileId && store) {
    const stats = store.usageStats?.[row.profileId];
    const operatorDisable = store.operatorDisabled?.[row.profileId];
    const agentDisable = store.agentDisabled?.[row.profileId];
    if (stats || operatorDisable || agentDisable) {
      const profile = store.profiles?.[row.profileId];
      const credentialExpiresAt = profile?.type === "oauth" || profile?.type === "token" ? profile.expires : undefined;
      const availability = resolveAccountAvailability({
        stats,
        provider: profile?.provider ?? row.provider,
        profileId: row.profileId,
        operatorDisable,
        agentDisable,
        credentialExpiresAt,
        now,
      });
      if (availability.state === "disabled") {
        if (availability.source === "operator" || availability.source === "agent") {
          return "disabled";
        }
        if (availability.reason === "auth_permanent") {
          return "needs-sign-in";
        }
        return "blocked";
      }
      if (!isAccountUsable(availability)) {
        return "blocked";
      }
    }
  }
  return isBlockedByUsageWindows(row) ? "blocked" : "active";
}

function enrichUsageStatusProviders(rows: readonly UsageStatusRow[], now: number): UsageStatusRow[] {
  if (rows.length === 0) {
    return [];
  }
  let store: AuthProfileStore | undefined;
  try {
    store = loadAuthProfileStoreForRuntime(undefined, USAGE_STATUS_STORE_READ_OPTIONS);
  } catch {
    store = undefined;
  }
  const storedAccounts = store ? readStoredAccounts(store) : {};
  return rows.map((row) => {
    const accountLabel = resolveUsageStatusAccountLabel(row, store, storedAccounts);
    const status = resolveUsageStatusAccountStatus(row, store, now);
    if (row.accountLabel === accountLabel && row.status === status) {
      return row;
    }
    return {
      ...row,
      ...(accountLabel !== undefined ? { accountLabel } : {}),
      status,
    };
  });
}

/**
 * Attaches deduplicated sorted `signIn.projectIds` to each own-sign-in usage entry via ONE bounded
 * `project_links` query across all unique `agentIds` (never a table scan).
 */
function attachOwnSignInProjectIds(
  entries: readonly OwnSignInUsageEntry[],
  warn: (msg: string) => void,
): OwnSignInUsageEntry[] {
  if (entries.length === 0) {
    return [];
  }
  const allAgentIds = [...new Set(entries.flatMap((entry) => entry.signIn.agentIds))];
  let linksByAgent = new Map<string, string[]>();
  if (allAgentIds.length > 0) {
    try {
      linksByAgent = listProjectIdsForEntities("agent", allAgentIds);
    } catch (error) {
      warn(`own sign-in project links unavailable: ${String(error)}`);
    }
  }
  return entries.map((entry) => {
    const projectIds = [
      ...new Set(
        entry.signIn.agentIds.flatMap((agentId) => {
          const linked = linksByAgent.get(agentId);
          return linked && linked.length > 0 ? linked : [DEFAULT_PROJECT_ID];
        }),
      ),
    ].toSorted();
    return {
      ...entry,
      signIn: {
        ...entry.signIn,
        projectIds,
      },
    };
  });
}

/**
 * A harness's own sign-in on a computer carries the email the person told (`signIn.email`). Only the operator's own
 * client keeps it; every other caller gets the entry without raw email PII or the told-email marker.
 */
function withSignInEmailsFor<T extends OwnSignInUsageEntry>(
  entries: readonly T[],
  client: GatewayClient | null | undefined,
): T[] {
  if (isAuthoritativeRouterOperator(client)) {
    return [...entries];
  }
  return entries.map((entry) => {
    if (entry.signIn.email === undefined && entry.signIn.emailTold === undefined) {
      return entry;
    }
    const { email: _email, emailTold: _emailTold, ...signIn } = entry.signIn;
    return { ...entry, signIn };
  });
}

type DateRange = { startMs: number; endMs: number };
type DateInterpretation = { mode: "utc" | "gateway" } | { mode: "specific"; utcOffsetMinutes: number };

function resolveSessionUsageFileOrRespond(
  key: string,
  respond: RespondFn,
): {
  config: ReturnType<typeof loadConfig>;
  entry: SessionEntry | undefined;
  agentId: string | undefined;
  sessionId: string;
  sessionFile: string;
} | null {
  const config = loadConfig();
  const { entry, storePath } = loadSessionEntry(key);

  // For discovered sessions (not in store), try using key as sessionId directly
  const parsed = parseAgentSessionKey(key);
  const agentId = parsed?.agentId;
  const rawSessionId = parsed?.rest ?? key;
  const sessionId = entry?.sessionId ?? rawSessionId;
  let sessionFile: string;
  try {
    const pathOpts = resolveSessionFilePathOptions({ storePath, agentId });
    sessionFile = resolveSessionFilePath(sessionId, entry, pathOpts);
  } catch {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `Invalid session key: ${key}`));
    return null;
  }

  return { config, entry, agentId, sessionId, sessionFile };
}

const parseDateParts = (raw: unknown): { year: number; monthIndex: number; day: number } | undefined => {
  if (typeof raw !== "string" || !raw.trim()) {
    return undefined;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!match) {
    return undefined;
  }
  const [, yearStr, monthStr, dayStr] = match;
  const year = Number(yearStr);
  const monthIndex = Number(monthStr) - 1;
  const day = Number(dayStr);
  if (!Number.isFinite(year) || !Number.isFinite(monthIndex) || !Number.isFinite(day)) {
    return undefined;
  }
  return { year, monthIndex, day };
};

/**
 * Parse a UTC offset string in the format UTC+H, UTC-H, UTC+HH, UTC-HH, UTC+H:MM, UTC-HH:MM.
 * Returns the UTC offset in minutes (east-positive), or undefined if invalid.
 */
const parseUtcOffsetToMinutes = (raw: unknown): number | undefined => {
  if (typeof raw !== "string" || !raw.trim()) {
    return undefined;
  }
  const match = /^UTC([+-])(\d{1,2})(?::([0-5]\d))?$/.exec(raw.trim());
  if (!match) {
    return undefined;
  }
  const sign = match[1] === "+" ? 1 : -1;
  const hours = Number(match[2]);
  const minutes = Number(match[3] ?? "0");
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) {
    return undefined;
  }
  if (hours > 14 || (hours === 14 && minutes !== 0)) {
    return undefined;
  }
  const totalMinutes = sign * (hours * 60 + minutes);
  if (totalMinutes < -12 * 60 || totalMinutes > 14 * 60) {
    return undefined;
  }
  return totalMinutes;
};

const resolveDateInterpretation = (params: { mode?: unknown; utcOffset?: unknown }): DateInterpretation => {
  if (params.mode === "gateway") {
    return { mode: "gateway" };
  }
  if (params.mode === "specific") {
    const utcOffsetMinutes = parseUtcOffsetToMinutes(params.utcOffset);
    if (utcOffsetMinutes !== undefined) {
      return { mode: "specific", utcOffsetMinutes };
    }
  }
  // Backward compatibility: when mode is missing (or invalid), keep current UTC interpretation.
  return { mode: "utc" };
};

/**
 * Parse a date string (YYYY-MM-DD) to start-of-day timestamp based on interpretation mode.
 * Returns undefined if invalid.
 */
const parseDateToMs = (raw: unknown, interpretation: DateInterpretation = { mode: "utc" }): number | undefined => {
  const parts = parseDateParts(raw);
  if (!parts) {
    return undefined;
  }
  const { year, monthIndex, day } = parts;
  if (interpretation.mode === "gateway") {
    const ms = new Date(year, monthIndex, day).getTime();
    return Number.isNaN(ms) ? undefined : ms;
  }
  if (interpretation.mode === "specific") {
    const ms = Date.UTC(year, monthIndex, day) - interpretation.utcOffsetMinutes * 60 * 1000;
    return Number.isNaN(ms) ? undefined : ms;
  }
  const ms = Date.UTC(year, monthIndex, day);
  return Number.isNaN(ms) ? undefined : ms;
};

const getTodayStartMs = (now: Date, interpretation: DateInterpretation): number => {
  if (interpretation.mode === "gateway") {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  }
  if (interpretation.mode === "specific") {
    const shifted = new Date(now.getTime() + interpretation.utcOffsetMinutes * 60 * 1000);
    return (
      Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) -
      interpretation.utcOffsetMinutes * 60 * 1000
    );
  }
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
};

const parseDays = (raw: unknown): number | undefined => {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.floor(raw);
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return Math.floor(parsed);
    }
  }
  return undefined;
};

/**
 * Get date range from params (startDate/endDate or days).
 * Falls back to last 30 days if not provided.
 */
const parseDateRange = (params: {
  startDate?: unknown;
  endDate?: unknown;
  days?: unknown;
  mode?: unknown;
  utcOffset?: unknown;
}): DateRange => {
  const now = new Date();
  const interpretation = resolveDateInterpretation(params);
  const todayStartMs = getTodayStartMs(now, interpretation);
  const todayEndMs = todayStartMs + DAY_MS - 1;

  const startMs = parseDateToMs(params.startDate, interpretation);
  const endMs = parseDateToMs(params.endDate, interpretation);

  if (startMs !== undefined && endMs !== undefined) {
    // endMs should be end of day
    return { startMs, endMs: endMs + DAY_MS - 1 };
  }

  const days = parseDays(params.days);
  if (days !== undefined) {
    const clampedDays = Math.max(1, days);
    const start = todayStartMs - (clampedDays - 1) * DAY_MS;
    return { startMs: start, endMs: todayEndMs };
  }

  // Default to last 30 days
  const defaultStartMs = todayStartMs - 29 * DAY_MS;
  return { startMs: defaultStartMs, endMs: todayEndMs };
};

type DiscoveredSessionWithAgent = DiscoveredSession & { agentId: string };

/**
 * Store rows for a bounded set of sessionIds, keyed by sessionId (#727).
 *
 * This replaces a map built over EVERY row of the combined store. The ids come
 * from the transcript discovery that has already run, so the rows read are
 * bounded by the answer rather than by how many sessions the tenant has.
 * Later targets win a duplicate sessionId, which is what the whole-map build's
 * `Map.set` in target order did.
 */
function loadStoreRowsBySessionId(
  targets: ReadonlyArray<{ agentId: string; storePath: string }>,
  sessionIds: readonly string[],
): Map<string, { key: string; entry: SessionEntry }> {
  const byTarget = new Map(targets.map((target, index) => [target.storePath, index]));
  const matches = findSessionEntriesBySessionIds(targets, sessionIds).toSorted(
    (left, right) =>
      (byTarget.get(left.storePath) ?? 0) - (byTarget.get(right.storePath) ?? 0) ||
      left.sessionKey.localeCompare(right.sessionKey),
  );
  const storeBySessionId = new Map<string, { key: string; entry: SessionEntry }>();
  for (const match of matches) {
    const sessionId = match.entry.sessionId;
    if (sessionId) {
      storeBySessionId.set(sessionId, {
        key: canonicalizeSessionKeyForAgent(match.agentId, match.sessionKey),
        entry: match.entry,
      });
    }
  }
  return storeBySessionId;
}

/** Newest wins when two namespaces canonicalise to the same key, as the merge did. */
function pickNewest(
  matches: ReadonlyArray<{ agentId: string; sessionKey: string; entry: SessionEntry }>,
): { key: string; entry: SessionEntry } | null {
  let best: { key: string; entry: SessionEntry } | null = null;
  for (const match of matches) {
    if (!best || (best.entry.updatedAt ?? 0) <= (match.entry.updatedAt ?? 0)) {
      best = { key: canonicalizeSessionKeyForAgent(match.agentId, match.sessionKey), entry: match.entry };
    }
  }
  return best;
}

async function discoverAllSessionsForUsage(params: {
  config: ReturnType<typeof loadConfig>;
  startMs: number;
  endMs: number;
}): Promise<DiscoveredSessionWithAgent[]> {
  const agents = listAgentsForGateway(params.config).agents;
  const results = await Promise.all(
    agents.map(async (agent) => {
      const sessions = await discoverAllSessions({
        agentId: agent.id,
        startMs: params.startMs,
        endMs: params.endMs,
      });
      return sessions.map((session) => ({ ...session, agentId: agent.id }));
    }),
  );
  return results.flat().toSorted((a, b) => b.mtime - a.mtime);
}

// Exposed for unit tests (kept as a single export to avoid widening the public API surface).
export const __test = {
  parseDateParts,
  parseUtcOffsetToMinutes,
  resolveDateInterpretation,
  parseDateToMs,
  getTodayStartMs,
  parseDays,
  parseDateRange,
  discoverAllSessionsForUsage,
};

export type { SessionUsageEntry, SessionsUsageAggregates, SessionsUsageResult };

type ApiKeyUsageTotals = {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
};

function emptyApiKeyUsageTotals(): ApiKeyUsageTotals {
  return {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0,
  };
}

function addApiKeyUsage(totals: ApiKeyUsageTotals, row: UsageRollupRow): void {
  totals.calls += row.calls;
  totals.inputTokens += row.inputTokens;
  totals.outputTokens += row.outputTokens;
  totals.cacheReadTokens += row.cacheReadTokens;
  totals.cacheWriteTokens += row.cacheWriteTokens;
  totals.totalTokens += row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens;
  totals.costUsd += row.costUsd;
}

function accumulate<T extends string>(into: Map<T, ApiKeyUsageTotals>, bucket: T, row: UsageRollupRow): void {
  let totals = into.get(bucket);
  if (!totals) {
    totals = emptyApiKeyUsageTotals();
    into.set(bucket, totals);
  }
  addApiKeyUsage(totals, row);
}

/**
 * Roll the per-key/day/model ledger up for the usage surfaces. Spend from a key
 * that has since been deleted is kept under its id, so a total never silently
 * shrinks when a key is tidied away.
 */
function summariseApiKeyUsage(range: DateRange) {
  const rows = listUsageRollups({ ...range, source: "proxy-call" });
  const byKey = new Map<
    string,
    {
      totals: ApiKeyUsageTotals;
      byModel: Map<string, ApiKeyUsageTotals>;
      byDay: Map<string, ApiKeyUsageTotals>;
    }
  >();
  for (const row of rows) {
    let entry = byKey.get(row.subjectId);
    if (!entry) {
      entry = { totals: emptyApiKeyUsageTotals(), byModel: new Map(), byDay: new Map() };
      byKey.set(row.subjectId, entry);
    }
    addApiKeyUsage(entry.totals, row);
    accumulate(entry.byModel, row.model, row);
    accumulate(entry.byDay, row.day, row);
  }

  const records = new Map(listApiKeys().map((record) => [record.id, record]));
  const ids = new Set([...records.keys(), ...byKey.keys()]);
  const keys = [...ids].map((id) => {
    const record = records.get(id);
    const entry = byKey.get(id);
    return {
      id,
      name: record?.name ?? "(deleted key)",
      keyPrefix: record?.keyPrefix ?? null,
      scopes: record?.scopes ?? [],
      createdAt: record?.createdAt ?? null,
      lastUsedAt: record?.lastUsedAt ?? null,
      revokedAt: record?.revokedAt ?? null,
      /** Authenticated attempts, which include calls that never completed. */
      useCount: record?.useCount ?? 0,
      totals: entry?.totals ?? emptyApiKeyUsageTotals(),
      byModel: [...(entry?.byModel ?? [])]
        .map(([model, totals]) => ({ model, ...totals }))
        .toSorted((a, b) => b.totalTokens - a.totalTokens),
      byDay: [...(entry?.byDay ?? [])]
        .map(([day, totals]) => ({ day, ...totals }))
        .toSorted((a, b) => a.day.localeCompare(b.day)),
    };
  });
  keys.sort((a, b) => b.totals.costUsd - a.totals.costUsd || b.totals.calls - a.totals.calls);
  return { startMs: range.startMs, endMs: range.endMs, updatedAt: Date.now(), keys };
}

/**
 * The Usage page's figures, served from the rollups.
 *
 * This replaces a read that stream-parsed every session transcript in range on
 * every request behind a 30-second cache. A rollup read is a handful of indexed
 * rows, so no cache is needed and none is kept -- the page is simply fast.
 *
 * Shape matches what the page already consumed, so the surface is unchanged:
 * daily buckets for the chart, totals for the tiles, and breakdowns by model
 * and by agent. Only agent work is summed here; spend through the raw LLM
 * endpoints creates no session and stays in its own section, as it always has.
 */
function summariseUsage(range: DateRange) {
  // The instance's own work: agent turns plus the model calls the system makes
  // for itself (compaction and its like). External API-key traffic stays in its
  // own section, as it always has.
  const rows = listUsageRollups({ ...range, source: ["session-turn", "system-call"] });

  const emptyTotals = () => ({
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    totalCost: 0,
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
    missingCostEntries: 0,
  });
  type Totals = ReturnType<typeof emptyTotals>;

  const add = (totals: Totals, row: UsageRollupRow): void => {
    totals.input += row.inputTokens;
    totals.output += row.outputTokens;
    totals.cacheRead += row.cacheReadTokens;
    totals.cacheWrite += row.cacheWriteTokens;
    totals.totalTokens += row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens;
    totals.totalCost += row.costUsd;
  };

  const totals = emptyTotals();
  const byDay = new Map<string, { tokens: number; cost: number; messages: number; toolCalls: number }>();
  const byModel = new Map<string, { count: number; totals: Totals }>();
  const byAgent = new Map<string, Totals>();
  let messages = 0;
  let toolCalls = 0;

  for (const row of rows) {
    add(totals, row);
    messages += row.calls;
    toolCalls += row.toolCalls;

    let day = byDay.get(row.day);
    if (!day) {
      day = { tokens: 0, cost: 0, messages: 0, toolCalls: 0 };
      byDay.set(row.day, day);
    }
    day.tokens += row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens;
    day.cost += row.costUsd;
    day.messages += row.calls;
    day.toolCalls += row.toolCalls;

    let model = byModel.get(row.model);
    if (!model) {
      model = { count: 0, totals: emptyTotals() };
      byModel.set(row.model, model);
    }
    model.count += row.calls;
    add(model.totals, row);

    let agent = byAgent.get(row.subjectId);
    if (!agent) {
      agent = emptyTotals();
      byAgent.set(row.subjectId, agent);
    }
    add(agent, row);
  }

  return {
    startDate: usageDay(range.startMs),
    endDate: usageDay(range.endMs),
    totals,
    // Ascending, so the chart reads left to right without sorting client-side.
    daily: [...byDay.entries()]
      .toSorted((a, b) => a[0].localeCompare(b[0]))
      .map(([date, bucket]) => ({ date, ...bucket })),
    byModel: [...byModel.entries()]
      .map(([model, entry]) => ({ model, count: entry.count, totals: entry.totals }))
      .toSorted((a, b) => b.totals.totalTokens - a.totals.totalTokens),
    byAgent: [...byAgent.entries()]
      .map(([agentId, agentTotals]) => ({ agentId, totals: agentTotals }))
      .toSorted((a, b) => b.totals.totalTokens - a.totals.totalTokens),
    messages: { total: messages, user: 0, assistant: messages, toolCalls, errors: 0 },
    // When this instance's metering changed (system calls became visible), so
    // the chart can mark the boundary instead of showing an unexplained step.
    meteringChangedAt: meteringChangedAt(),
    updatedAt: Date.now(),
  };
}

export const usageHandlers: GatewayRequestHandlers = {
  "usage.status": async ({ respond, params, context, client }) => {
    // The central account orchestrator owns provider-specific request floors,
    // backoff and concurrent-load dedup across every caller. `force` is the
    // operator pressing refresh in the header status panel, and nothing else in
    // the product sends it: an automatic caller that wants fresher data waits
    // for the floor like everything else. It clears the floors we chose, never
    // a provider's own Retry-After, and at most once every 30s per account.
    const force = (params as { force?: boolean } | undefined)?.force === true;
    const summary = await loadProviderUsageSummaryCached({ force });
    try {
      await reconcileProviderUsageCooldowns(summary);
    } catch (error) {
      // Usage reporting must remain available if cooldown persistence fails.
      // A later usage poll will retry the reconciliation.
      context.logGateway.warn(`provider cooldown reconciliation failed: ${String(error)}`);
    }
    if (force) {
      await refreshAllOwnSignInMachineQuotas({
        force: true,
        timeoutMs: 8_000,
        ...(context.nodeRegistry ? { deps: createMachineQuotaRunnerDeps(context.nodeRegistry) } : {}),
      }).catch(() => undefined);
    }
    // Each own sign-in's tile on a computer, from its harness's sign-in hook, added after the reconciler so it never
    // takes them for an account of Arc's (`agents/harnesses/sign-in.ts`).
    const signIns: OwnSignInUsageEntry[] = [];
    for (const [harness, hook] of harnessSignIns()) {
      try {
        signIns.push(...hook.usageEntries());
      } catch (error) {
        context.logGateway.warn(`${harness} usage entries unavailable: ${String(error)}`);
      }
    }
    // A harness's own sign-in carries the email the person told (`signIn.email`). Only the operator's own client
    // keeps it; non-operator READ callers receive the entry without raw emails. Attach server-side `signIn.projectIds`
    // via one bounded `project_links` read so header meters follow the chat's project (D-1215).
    const ownSignIns = withSignInEmailsFor(
      attachOwnSignInProjectIds(signIns, (msg) => context.logGateway.warn(msg)),
      client,
    );
    const providers = enrichUsageStatusProviders([...summary.providers, ...ownSignIns], Date.now());
    respond(true, { ...summary, providers }, undefined);
  },
  "usage.clients": async ({ respond }) => {
    // Per-client call/token counters for external callers of the OpenAI-compat
    // HTTP endpoint (Fold's memory indexer, etc). Pure in-memory read.
    respond(true, getClientUsageStats(), undefined);
  },
  "usage.apiKeys": async ({ respond, params }) => {
    // Per-key spend through the raw protocol proxy, from the durable ledger.
    // Keys with no spend in range still appear, so an operator can see that a
    // key exists and has cost nothing rather than wondering if it is missing.
    const { startMs, endMs } = parseDateRange({
      startDate: params?.startDate,
      endDate: params?.endDate,
      days: params?.days,
      mode: params?.mode,
      utcOffset: params?.utcOffset,
    });
    respond(true, summariseApiKeyUsage({ startMs, endMs }), undefined);
  },
  "usage.summary": async ({ respond, params }) => {
    // What the Usage page reads. Indexed rollup rows, no transcript scan and no
    // cache in front of it.
    const { startMs, endMs } = parseDateRange({
      startDate: params?.startDate,
      endDate: params?.endDate,
      days: params?.days,
      mode: params?.mode,
      utcOffset: params?.utcOffset,
    });
    respond(true, summariseUsage({ startMs, endMs }), undefined);
  },
  "usage.log": async ({ respond, params }) => {
    // One page of individual calls behind the spend figures (#430). The ledger
    // aggregates on write, so this is the only surface that can answer what a
    // key actually sent and when. Paging is server-side and hard-capped in the
    // store, so a caller cannot ask for an unbounded read.
    const p = params ?? {};
    const asText = (value: unknown): string | undefined =>
      typeof value === "string" && value.trim() ? value.trim() : undefined;
    const asCount = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isFinite(value) ? value : undefined;
    const source = asText(p.source);
    const outcome = asText(p.outcome);
    respond(
      true,
      {
        ...listUsageEvents({
          source: source === "proxy-call" || source === "session-turn" ? source : undefined,
          subjectId: asText(p.subjectId),
          model: asText(p.model),
          outcome: outcome === "ok" || outcome === "error" || outcome === "aborted" ? outcome : undefined,
          startMs: asCount(p.startMs),
          endMs: asCount(p.endMs),
          limit: asCount(p.limit),
          skip: asCount(p.skip),
        }),
        maxLimit: USAGE_LOG_MAX_LIMIT,
        updatedAt: Date.now(),
      },
      undefined,
    );
  },
  "usage.cost": async ({ respond, params }) => {
    const { startMs, endMs } = parseDateRange({
      startDate: params?.startDate,
      endDate: params?.endDate,
      days: params?.days,
      mode: params?.mode,
      utcOffset: params?.utcOffset,
    });
    const summary: CostUsageSummary = summariseCostUsageRollups({ startMs, endMs });
    respond(true, summary, undefined);
  },
  "sessions.usage": async ({ respond, params }) => {
    if (!validateSessionsUsageParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid sessions.usage params: ${formatValidationErrors(validateSessionsUsageParams.errors)}`,
        ),
      );
      return;
    }

    const p = params;
    const config = loadConfig();
    const { startMs, endMs } = parseDateRange({
      startDate: p.startDate,
      endDate: p.endDate,
      mode: p.mode,
      utcOffset: p.utcOffset,
    });
    const limit = typeof p.limit === "number" && Number.isFinite(p.limit) ? p.limit : 50;
    const includeContextWeight = p.includeContextWeight ?? false;
    const specificKey = typeof p.key === "string" ? p.key.trim() : null;

    // Bounded reads only (#727): the store is queried for the rows this answer
    // names, by indexed point or batch lookup, never materialised whole.
    const targets = resolveGatewaySessionStoreTargets(config);
    const storeConfig = config.session?.store;
    // Spelled exactly as `loadCombinedSessionStoreForGateway` spelled it, so the
    // value this handler passes to `resolveSessionFilePathOptions` is unchanged:
    // a resolved path for a single configured store, the raw config string for a
    // per-agent template, and "(multiple)" when nothing is configured.
    const storePath =
      typeof storeConfig === "string" && storeConfig.trim()
        ? storeConfig.includes("{agentId}")
          ? storeConfig.trim()
          : (targets[0]?.storePath ?? storeConfig.trim())
        : "(multiple)";
    const now = Date.now();

    // Merge discovered sessions with store entries
    type MergedEntry = {
      key: string;
      sessionId: string;
      sessionFile: string;
      label?: string;
      updatedAt: number;
      storeEntry?: SessionEntry;
      firstUserMessage?: string;
    };

    const mergedEntries: MergedEntry[] = [];

    // Optimization: If a specific key is requested, skip full directory scan
    if (specificKey) {
      const parsed = parseAgentSessionKey(specificKey);
      const agentIdFromKey = parsed?.agentId;
      const keyRest = parsed?.rest ?? specificKey;

      // Prefer the store entry when available, even if the caller provides a discovered key
      // (`agent:<id>:<sessionId>`) for a session that now has a canonical store key.
      const storeMatch = pickNewest(findSessionEntriesByCanonicalKey(targets, specificKey));
      const storeByIdMatch = loadStoreRowsBySessionId(targets, [keyRest]).get(keyRest) ?? null;
      const resolvedStoreKey = storeMatch?.key ?? storeByIdMatch?.key ?? specificKey;
      const storeEntry = storeMatch?.entry ?? storeByIdMatch?.entry;
      const sessionId = storeEntry?.sessionId ?? keyRest;

      // Resolve the session file path
      let sessionFile: string | undefined;
      try {
        const pathOpts = resolveSessionFilePathOptions({
          storePath: storePath !== "(multiple)" ? storePath : undefined,
          agentId: agentIdFromKey,
        });
        sessionFile = resolveExistingUsageSessionFile({
          sessionId,
          sessionEntry: storeEntry,
          sessionFile: resolveSessionFilePath(sessionId, storeEntry, pathOpts),
          agentId: agentIdFromKey,
        });
      } catch {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `Invalid session reference: ${specificKey}`));
        return;
      }

      if (sessionFile) {
        try {
          const stats = fs.statSync(sessionFile);
          if (stats.isFile()) {
            mergedEntries.push({
              key: resolvedStoreKey,
              sessionId,
              sessionFile,
              label: storeEntry?.label,
              updatedAt: storeEntry?.updatedAt ?? stats.mtimeMs,
              storeEntry,
            });
          }
        } catch {
          // File doesn't exist - no results for this key
        }
      }
    } else {
      // Full discovery for list view
      const discoveredSessions = await discoverAllSessionsForUsage({
        config,
        startMs,
        endMs,
      });

      // Only the discovered sessions' rows are read, in one indexed batch.
      const storeBySessionId = loadStoreRowsBySessionId(
        targets,
        discoveredSessions.map((discovered) => discovered.sessionId),
      );

      for (const discovered of discoveredSessions) {
        const storeMatch = storeBySessionId.get(discovered.sessionId);
        if (storeMatch) {
          // Named session from store
          mergedEntries.push({
            key: storeMatch.key,
            sessionId: discovered.sessionId,
            sessionFile: discovered.sessionFile,
            label: storeMatch.entry.label,
            updatedAt: storeMatch.entry.updatedAt ?? discovered.mtime,
            storeEntry: storeMatch.entry,
          });
        } else {
          // Unnamed session - use session ID as key, no label
          mergedEntries.push({
            // Keep agentId in the key so the dashboard can attribute sessions and later fetch logs.
            key: `agent:${discovered.agentId}:${discovered.sessionId}`,
            sessionId: discovered.sessionId,
            sessionFile: discovered.sessionFile,
            label: undefined, // No label for unnamed sessions
            updatedAt: discovered.mtime,
          });
        }
      }
    }

    // Sort by most recent first
    mergedEntries.sort((a, b) => b.updatedAt - a.updatedAt);

    // Apply limit
    const limitedEntries = mergedEntries.slice(0, limit);

    // Load usage for each session
    const sessions: SessionUsageEntry[] = [];
    const aggregateTotals = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      totalCost: 0,
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
      missingCostEntries: 0,
    };
    const aggregateMessages: SessionMessageCounts = {
      total: 0,
      user: 0,
      assistant: 0,
      toolCalls: 0,
      toolResults: 0,
      errors: 0,
    };
    const toolAggregateMap = new Map<string, number>();
    const byModelMap = new Map<string, SessionModelUsage>();
    const byProviderMap = new Map<string, SessionModelUsage>();
    const byAgentMap = new Map<string, CostUsageTotals>();
    const byChannelMap = new Map<string, CostUsageTotals>();
    const dailyAggregateMap = new Map<
      string,
      {
        date: string;
        tokens: number;
        cost: number;
        messages: number;
        toolCalls: number;
        errors: number;
      }
    >();
    const latencyTotals = {
      count: 0,
      sum: 0,
      min: Number.POSITIVE_INFINITY,
      max: 0,
      p95Max: 0,
    };
    const dailyLatencyMap = new Map<
      string,
      { date: string; count: number; sum: number; min: number; max: number; p95Max: number }
    >();
    const modelDailyMap = new Map<string, SessionDailyModelUsage>();

    const emptyTotals = (): CostUsageTotals => ({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      totalCost: 0,
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
      missingCostEntries: 0,
    });
    const mergeTotals = (target: CostUsageTotals, source: CostUsageTotals) => {
      target.input += source.input;
      target.output += source.output;
      target.cacheRead += source.cacheRead;
      target.cacheWrite += source.cacheWrite;
      target.totalTokens += source.totalTokens;
      target.totalCost += source.totalCost;
      target.inputCost += source.inputCost;
      target.outputCost += source.outputCost;
      target.cacheReadCost += source.cacheReadCost;
      target.cacheWriteCost += source.cacheWriteCost;
      target.missingCostEntries += source.missingCostEntries;
    };

    for (const merged of limitedEntries) {
      const agentId = parseAgentSessionKey(merged.key)?.agentId;
      const usage = await loadSessionCostSummary({
        sessionId: merged.sessionId,
        sessionEntry: merged.storeEntry,
        sessionFile: merged.sessionFile,
        config,
        agentId,
        startMs,
        endMs,
      });

      if (usage) {
        aggregateTotals.input += usage.input;
        aggregateTotals.output += usage.output;
        aggregateTotals.cacheRead += usage.cacheRead;
        aggregateTotals.cacheWrite += usage.cacheWrite;
        aggregateTotals.totalTokens += usage.totalTokens;
        aggregateTotals.totalCost += usage.totalCost;
        aggregateTotals.inputCost += usage.inputCost;
        aggregateTotals.outputCost += usage.outputCost;
        aggregateTotals.cacheReadCost += usage.cacheReadCost;
        aggregateTotals.cacheWriteCost += usage.cacheWriteCost;
        aggregateTotals.missingCostEntries += usage.missingCostEntries;
      }

      const channel = merged.storeEntry?.channel ?? merged.storeEntry?.origin?.provider;
      const chatType = merged.storeEntry?.chatType ?? merged.storeEntry?.origin?.chatType;

      if (usage) {
        if (usage.messageCounts) {
          aggregateMessages.total += usage.messageCounts.total;
          aggregateMessages.user += usage.messageCounts.user;
          aggregateMessages.assistant += usage.messageCounts.assistant;
          aggregateMessages.toolCalls += usage.messageCounts.toolCalls;
          aggregateMessages.toolResults += usage.messageCounts.toolResults;
          aggregateMessages.errors += usage.messageCounts.errors;
        }

        if (usage.toolUsage) {
          for (const tool of usage.toolUsage.tools) {
            toolAggregateMap.set(tool.name, (toolAggregateMap.get(tool.name) ?? 0) + tool.count);
          }
        }

        if (usage.modelUsage) {
          for (const entry of usage.modelUsage) {
            const modelKey = `${entry.provider ?? "unknown"}::${entry.model ?? "unknown"}`;
            const modelExisting =
              byModelMap.get(modelKey) ??
              ({
                provider: entry.provider,
                model: entry.model,
                count: 0,
                totals: emptyTotals(),
              } as SessionModelUsage);
            modelExisting.count += entry.count;
            mergeTotals(modelExisting.totals, entry.totals);
            byModelMap.set(modelKey, modelExisting);

            const providerKey = entry.provider ?? "unknown";
            const providerExisting =
              byProviderMap.get(providerKey) ??
              ({
                provider: entry.provider,
                model: undefined,
                count: 0,
                totals: emptyTotals(),
              } as SessionModelUsage);
            providerExisting.count += entry.count;
            mergeTotals(providerExisting.totals, entry.totals);
            byProviderMap.set(providerKey, providerExisting);
          }
        }

        mergeUsageLatency(latencyTotals, usage.latency);
        mergeUsageDailyLatency(dailyLatencyMap, usage.dailyLatency);

        if (usage.dailyModelUsage) {
          for (const entry of usage.dailyModelUsage) {
            const key = `${entry.date}::${entry.provider ?? "unknown"}::${entry.model ?? "unknown"}`;
            const existing =
              modelDailyMap.get(key) ??
              ({
                date: entry.date,
                provider: entry.provider,
                model: entry.model,
                tokens: 0,
                cost: 0,
                count: 0,
              } as SessionDailyModelUsage);
            existing.tokens += entry.tokens;
            existing.cost += entry.cost;
            existing.count += entry.count;
            modelDailyMap.set(key, existing);
          }
        }

        if (agentId) {
          const agentTotals = byAgentMap.get(agentId) ?? emptyTotals();
          mergeTotals(agentTotals, usage);
          byAgentMap.set(agentId, agentTotals);
        }

        if (channel) {
          const channelTotals = byChannelMap.get(channel) ?? emptyTotals();
          mergeTotals(channelTotals, usage);
          byChannelMap.set(channel, channelTotals);
        }

        if (usage.dailyBreakdown) {
          for (const day of usage.dailyBreakdown) {
            const daily = dailyAggregateMap.get(day.date) ?? {
              date: day.date,
              tokens: 0,
              cost: 0,
              messages: 0,
              toolCalls: 0,
              errors: 0,
            };
            daily.tokens += day.tokens;
            daily.cost += day.cost;
            dailyAggregateMap.set(day.date, daily);
          }
        }

        if (usage.dailyMessageCounts) {
          for (const day of usage.dailyMessageCounts) {
            const daily = dailyAggregateMap.get(day.date) ?? {
              date: day.date,
              tokens: 0,
              cost: 0,
              messages: 0,
              toolCalls: 0,
              errors: 0,
            };
            daily.messages += day.total;
            daily.toolCalls += day.toolCalls;
            daily.errors += day.errors;
            dailyAggregateMap.set(day.date, daily);
          }
        }
      }

      sessions.push({
        key: merged.key,
        label: merged.label,
        sessionId: merged.sessionId,
        updatedAt: merged.updatedAt,
        agentId,
        channel,
        chatType,
        origin: merged.storeEntry?.origin,
        modelOverride: merged.storeEntry?.modelOverride,
        providerOverride: merged.storeEntry?.providerOverride,
        modelProvider: merged.storeEntry?.modelProvider,
        model: merged.storeEntry?.model,
        usage,
        contextWeight: includeContextWeight ? (merged.storeEntry?.systemPromptReport ?? null) : undefined,
      });
    }

    // Format dates back to YYYY-MM-DD strings
    const formatDateStr = (ms: number) => {
      const d = new Date(ms);
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
    };

    const tail = buildUsageAggregateTail({
      byChannelMap: byChannelMap,
      latencyTotals,
      dailyLatencyMap,
      modelDailyMap,
      dailyMap: dailyAggregateMap,
    });

    const aggregates: SessionsUsageAggregates = {
      messages: aggregateMessages,
      tools: {
        totalCalls: Array.from(toolAggregateMap.values()).reduce((sum, count) => sum + count, 0),
        uniqueTools: toolAggregateMap.size,
        tools: Array.from(toolAggregateMap.entries())
          .map(([name, count]) => ({ name, count }))
          .toSorted((a, b) => b.count - a.count),
      },
      byModel: Array.from(byModelMap.values()).toSorted((a, b) => {
        const costDiff = (b.totals?.totalCost ?? 0) - (a.totals?.totalCost ?? 0);
        if (costDiff !== 0) {
          return costDiff;
        }
        return (b.totals?.totalTokens ?? 0) - (a.totals?.totalTokens ?? 0);
      }),
      byProvider: Array.from(byProviderMap.values()).toSorted((a, b) => {
        const costDiff = (b.totals?.totalCost ?? 0) - (a.totals?.totalCost ?? 0);
        if (costDiff !== 0) {
          return costDiff;
        }
        return (b.totals?.totalTokens ?? 0) - (a.totals?.totalTokens ?? 0);
      }),
      byAgent: Array.from(byAgentMap.entries())
        .map(([id, totals]) => ({ agentId: id, totals }))
        .toSorted((a, b) => (b.totals?.totalCost ?? 0) - (a.totals?.totalCost ?? 0)),
      ...tail,
    };

    const result: SessionsUsageResult = {
      updatedAt: now,
      startDate: formatDateStr(startMs),
      endDate: formatDateStr(endMs),
      sessions,
      totals: aggregateTotals,
      aggregates,
    };

    respond(true, result, undefined);
  },
  "sessions.usage.timeseries": async ({ respond, params }) => {
    const key = typeof params?.key === "string" ? params.key.trim() : null;
    if (!key) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "key is required for timeseries"));
      return;
    }

    const resolved = resolveSessionUsageFileOrRespond(key, respond);
    if (!resolved) {
      return;
    }
    const { config, entry, agentId, sessionId, sessionFile } = resolved;

    const timeseries = await loadSessionUsageTimeSeries({
      sessionId,
      sessionEntry: entry,
      sessionFile,
      config,
      agentId,
      maxPoints: 200,
    });

    if (!timeseries) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `No transcript found for session: ${key}`));
      return;
    }

    respond(true, timeseries, undefined);
  },
  "sessions.usage.logs": async ({ respond, params }) => {
    const key = typeof params?.key === "string" ? params.key.trim() : null;
    if (!key) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "key is required for logs"));
      return;
    }

    const limit =
      typeof params?.limit === "number" && Number.isFinite(params.limit) ? Math.min(params.limit, 1000) : 200;

    const resolved = resolveSessionUsageFileOrRespond(key, respond);
    if (!resolved) {
      return;
    }
    const { config, entry, agentId, sessionId, sessionFile } = resolved;

    const { loadSessionLogs } = await import("../../infra/session-cost-usage.js");
    const logs = await loadSessionLogs({
      sessionId,
      sessionEntry: entry,
      sessionFile,
      config,
      agentId,
      limit,
    });

    respond(true, { logs: logs ?? [] }, undefined);
  },
};
