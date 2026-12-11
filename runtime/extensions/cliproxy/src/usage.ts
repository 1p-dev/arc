/**
 * CLIProxyAPI usage from its own management API (router plan v2, B-5a): the accounts behind the router, their health
 * and windows, and one header tile that follows the router's pools.
 *
 * Read with the router's management key, which core resolves from the router panel's link and hands only to this
 * module's `fetchCliProxyUsageSnapshot` (usage `authMode: "router-management"`). The chat client key has no usage
 * route and is never used here. Shapes are CLIProxyAPI v8.0.52's (`6e6afab`): `auth_files.go` ListAuthFiles,
 * `sdk/cliproxy/auth/quota_signals.go`, `plugin_quota.go` FetchCredentialQuota and `sdk/pluginapi/types.go`
 * QuotaFetchResponse, checked against a live answer.
 */
import {
  buildUsageErrorSnapshot,
  buildUsageHttpErrorSnapshot,
  clampPercent,
  withTimeout,
  type ProviderUsageAccountStatus,
  type ProviderUsageSnapshot,
  type UsageWindow,
} from "player-one/plugin-sdk/provider-usage";
import { cliProxyAccountStatus } from "./account-status.js";
import { requestCliProxyManagement, resolveCliProxyManagementRoot } from "./management-api.js";
import { resolveCliProxyCredentialUpstream } from "./upstreams.js";
import { CLIPROXY_PROVIDER_ID } from "./wires.js";

/** Non-secret vendor profile fields parsed from Claude/Codex/Antigravity usage reads. */
export type RouterAccountProfileData = {
  provider: string;
  profileSource: "oauth";
  email?: string;
  name?: string;
  plan?: string;
  planLabel?: string;
  orgName?: string;
  rateTier?: string;
  accountId?: string;
  fetchedAt: number;
  details?: Record<string, unknown>;
};

/** Internal parsed view of one CLIProxyAPI credential entry from `/v8/management/credentials`. */
export type CliProxyUsageAccount = {
  ref: string;
  label: string;
  type: string;
  plan: string;
  upstreamId?: string;
  company?: string;
  tier?: string;
  status: ProviderUsageAccountStatus;
  retryAt?: number;
  windows: UsageWindow[];
  recentRequests?: { success: number; failed: number };
};

export const CLIPROXY_USAGE_LABEL = "CLIProxyAPI";
/** Ten-minute buckets in three hours. */
const RECENT_BUCKETS = 18;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function finite(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isoTime(value: unknown): number | undefined {
  const raw = text(value);
  if (!raw) {
    return undefined;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** A reset given as Unix seconds (Anthropic) or an ISO time (the quota plugin). */
function resetTime(value: unknown): number | undefined {
  const numeric = finite(value);
  if (numeric !== undefined && numeric > 0) {
    return numeric < 10_000_000_000 ? numeric * 1000 : numeric;
  }
  return isoTime(value);
}

/** A fraction (0.07) as a percentage, rounded to hundredths so float noise (7.000000000000001) never shows. */
function fractionPercent(fraction: number): number {
  return clampPercent(Math.round(fraction * 10_000) / 100);
}

function signal(signals: Record<string, unknown>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(signals)) {
    if (key.toLowerCase() === wanted) {
      return text(value);
    }
  }
  return undefined;
}

/** Claude's unified 5-hour and 7-day windows, from the `Anthropic-Ratelimit-Unified-*` headers the router kept. */
function claudeSignalWindows(signals: Record<string, unknown>): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const [key, label] of [
    ["5h", "5h"],
    ["7d", "Week"],
  ] as const) {
    const utilization = finite(signal(signals, `Anthropic-Ratelimit-Unified-${key}-Utilization`));
    if (utilization === undefined) {
      continue;
    }
    const status = signal(signals, `Anthropic-Ratelimit-Unified-${key}-Status`)?.toLowerCase();
    const resetAt = resetTime(signal(signals, `Anthropic-Ratelimit-Unified-${key}-Reset`));
    const blocked = status === "rejected";
    windows.push({
      label,
      usedPercent: blocked ? 100 : fractionPercent(utilization),
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(blocked ? { blocked: true, ...(resetAt !== undefined ? { retryAt: resetAt } : {}) } : {}),
    });
  }
  return windows;
}

function minutesLabel(minutes: number | undefined, fallback: string): string {
  if (minutes === undefined || minutes <= 0) {
    return fallback;
  }
  if (minutes === 10_080) {
    return "Week";
  }
  if (minutes % 1440 === 0) {
    return minutes === 1440 ? "Day" : `${minutes / 1440}d`;
  }
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

/** Codex's primary and secondary windows, from the `X-Codex-Primary-*` / `-Secondary-*` headers the router kept. */
function codexSignalWindows(signals: Record<string, unknown>, observedAt: number | undefined): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const [key, fallback] of [
    ["Primary", "5h"],
    ["Secondary", "Week"],
  ] as const) {
    const used = finite(signal(signals, `X-Codex-${key}-Used-Percent`));
    if (used === undefined) {
      continue;
    }
    const label = minutesLabel(finite(signal(signals, `X-Codex-${key}-Window-Minutes`)), fallback);
    const resetAfter = finite(signal(signals, `X-Codex-${key}-Reset-After-Seconds`));
    const resetAt =
      resetTime(signal(signals, `X-Codex-${key}-Reset-At`)) ??
      (resetAfter !== undefined && observedAt !== undefined ? observedAt + resetAfter * 1000 : undefined);
    windows.push({ label, usedPercent: clampPercent(used), ...(resetAt !== undefined ? { resetAt } : {}) });
  }
  return windows;
}

function bucketLabel(group: string | undefined, window: string | undefined): string {
  const raw = (window ?? "").toLowerCase();
  const short = /^(5h|five)/u.test(raw)
    ? "5h"
    : /^(7d|week)/u.test(raw)
      ? "Week"
      : /^(1d|24h|day|daily)/u.test(raw)
        ? "Day"
        : (window ?? "Limit");
  return group ? `${group} · ${short}` : short;
}

/** Windows from the router's quota plugin (`QuotaFetchResponse.groups[].buckets[]`, a fraction remaining). */
/**
 * CLIProxyAPI marks a whole credential `quota_blocked` when one model group is spent (Antigravity's "Claude and GPT
 * models" week while Gemini still serves). An account with a group that still serves is serving: it reads active, and
 * the spent group's window keeps its block and retry time for the detail (4.0.47 soak, A-1201-10).
 */
export function servingGroupsLift(account: CliProxyUsageAccount): CliProxyUsageAccount {
  if (account.status !== "blocked") {
    return account;
  }
  const groups = new Map<string, boolean>();
  for (const window of account.windows) {
    if (window.accountWide !== false) {
      return account;
    }
    const group = window.label.split(" · ")[0] ?? window.label;
    groups.set(group, (groups.get(group) ?? false) || window.blocked === true);
  }
  if (groups.size < 2 || ![...groups.values()].some((blocked) => !blocked)) {
    return account;
  }
  const { retryAt: _retryAt, ...rest } = account;
  return { ...rest, status: "active" };
}

export function parseCliProxyQuotaFetch(payload: unknown): UsageWindow[] {
  if (!isRecord(payload) || !Array.isArray(payload.groups)) {
    return [];
  }
  const windows: UsageWindow[] = [];
  const several = payload.groups.length > 1;
  for (const group of payload.groups) {
    if (!isRecord(group) || !Array.isArray(group.buckets)) {
      continue;
    }
    const groupName = several ? (text(group.displayName) ?? text(group.display_name)) : undefined;
    for (const bucket of group.buckets) {
      if (!isRecord(bucket) || bucket.disabled === true) {
        continue;
      }
      const remaining = finite(bucket.remainingFraction ?? bucket.remaining_fraction);
      if (remaining === undefined) {
        continue;
      }
      const resetAt = resetTime(bucket.resetTime ?? bucket.reset_time);
      const usedPercent = fractionPercent(1 - remaining);
      const blocked = remaining <= 0;
      windows.push({
        label: bucketLabel(groupName, text(bucket.window)),
        usedPercent,
        // One model group's limit (Antigravity's "Claude and GPT models" beside "Gemini Models") stops that group,
        // not the account: the other group still serves.
        ...(several ? { accountWide: false } : {}),
        ...(resetAt !== undefined ? { resetAt } : {}),
        ...(blocked ? { blocked: true, ...(resetAt !== undefined ? { retryAt: resetAt } : {}) } : {}),
      });
    }
  }
  return windows;
}

type CredentialAccount = CliProxyUsageAccount & {
  /** The router's quota plugin covers this account (`supports_quota`). */
  supportsQuota: boolean;
};

function accountStatus(entry: Record<string, unknown>, now: number): Pick<CliProxyUsageAccount, "status" | "retryAt"> {
  const nextRetryAt = isoTime(entry.next_retry_after);
  return cliProxyAccountStatus(
    {
      status: text(entry.status),
      disabled: entry.disabled === true,
      unavailable: entry.unavailable === true,
      requiresSignIn: entry.requires_sign_in === true,
      quotaBlocked: entry.quota_blocked === true,
      ...(nextRetryAt !== undefined ? { nextRetryAt } : {}),
      cooldowns: (Array.isArray(entry.cooldowns) ? entry.cooldowns.filter(isRecord) : []).map((cooldown) => {
        const retryAt = isoTime(cooldown.retry_at);
        return { scope: text(cooldown.scope) ?? "", ...(retryAt !== undefined ? { retryAt } : {}) };
      }),
    },
    now,
  );
}

function recentRequests(entry: Record<string, unknown>): CliProxyUsageAccount["recentRequests"] {
  if (!Array.isArray(entry.recent_requests)) {
    return undefined;
  }
  let success = 0;
  let failed = 0;
  for (const bucket of entry.recent_requests.slice(-RECENT_BUCKETS)) {
    if (isRecord(bucket)) {
      success += finite(bucket.success) ?? 0;
      failed += finite(bucket.failed) ?? 0;
    }
  }
  return { success, failed };
}

/** Codex's plan tier from its `id_token` claims (`plus`, `pro`); a short word or nothing. */
function codexTier(entry: Record<string, unknown>): string | undefined {
  const claims = isRecord(entry.id_token) ? entry.id_token : undefined;
  const tier = text(claims?.plan_type);
  return tier && /^[a-z][a-z0-9_-]{0,23}$/u.test(tier) ? tier : undefined;
}

/**
 * The accounts in `GET /v8/management/credentials`. Labels come from the router's `label` or `email` for a sign-in;
 * an API-key account is named by its plan and number, because its `account` (and possibly its label) is the key.
 * Nothing else from an entry is kept: no `account`, `id_token` (beyond Codex's tier), path or project id.
 */
/**
 * A window as it stands now, from the router's last reading of it. The router keeps the vendor's figures from the
 * account's last request, which can be hours old (A-1201-10): a window whose reset time has passed has reset since, so
 * it reads 0% and not blocked, with no reset time (never "Now"); a blocked window with no reset time whose retry time
 * has passed is no longer blocked.
 */
export function settlePassedWindows(windows: readonly UsageWindow[], now: number): UsageWindow[] {
  return windows.map((window) => {
    if (window.resetAt !== undefined && window.resetAt <= now) {
      return {
        label: window.label,
        usedPercent: 0,
        ...(window.accountWide !== undefined ? { accountWide: window.accountWide } : {}),
      };
    }
    // Only a window with no reset time of its own: one whose reset is still ahead stays blocked until it resets, so a
    // cooldown it holds is never lifted early (review-768 P2-2).
    if (window.blocked && window.resetAt === undefined && window.retryAt !== undefined && window.retryAt <= now) {
      const { blocked: _blocked, retryAt: _retryAt, ...rest } = window;
      return rest;
    }
    return window;
  });
}

export function parseCliProxyCredentials(payload: unknown, now: number): CredentialAccount[] | null {
  if (!isRecord(payload) || !Array.isArray(payload.files)) {
    return null;
  }
  const keyCounts = new Map<string, number>();
  const accounts: CredentialAccount[] = [];
  for (const entry of payload.files) {
    if (!isRecord(entry)) {
      continue;
    }
    const ref = text(entry.auth_index);
    const type = (text(entry.provider) ?? text(entry.type))?.toLowerCase();
    if (!ref || !type) {
      continue;
    }
    const signIn = text(entry.account_type) === "oauth";
    const upstream = resolveCliProxyCredentialUpstream(type, signIn);
    const plan = upstream?.label ?? type;
    const upstreamId = upstream?.id ?? type;
    const company = upstream?.company;
    let label: string;
    if (signIn) {
      label = text(entry.label) ?? text(entry.email) ?? plan;
    } else {
      const count = (keyCounts.get(upstreamId) ?? 0) + 1;
      keyCounts.set(upstreamId, count);
      label = `${plan} key ${count}`;
    }
    const quota = isRecord(entry.quota) ? entry.quota : undefined;
    const signals = isRecord(quota?.signals) ? quota.signals : {};
    const windows = settlePassedWindows(
      type === "claude"
        ? claudeSignalWindows(signals)
        : type === "codex"
          ? codexSignalWindows(signals, isoTime(quota?.observed_at))
          : [],
      now,
    );
    const tier = type === "codex" ? codexTier(entry) : undefined;
    const requests = recentRequests(entry);
    accounts.push({
      ref,
      label,
      type,
      plan,
      upstreamId,
      ...(company ? { company } : {}),
      ...(tier ? { tier } : {}),
      ...accountStatus(entry, now),
      windows,
      ...(requests ? { recentRequests: requests } : {}),
      supportsQuota: entry.supports_quota === true,
    });
  }
  return accounts;
}

function tightest(windows: readonly UsageWindow[]): UsageWindow | undefined {
  let worst: UsageWindow | undefined;
  for (const window of windows) {
    const score = window.blocked ? 101 : window.usedPercent;
    const worstScore = worst ? (worst.blocked ? 101 : worst.usedPercent) : -1;
    if (score > worstScore) {
      worst = window;
    }
  }
  return worst;
}

/**
 * The tile's windows: one per plan. CLIProxyAPI rotates between the accounts of one plan, so a plan is limited only
 * when every account in it is: its window is its best serving account's tightest window. A plan whose accounts are all
 * blocked or cooling is blocked until the first comes back. A plan with no serving account that has a reading shows
 * nothing, never 0%. The tightest plan comes first, so the tile reads it.
 *
 * The tile says what the router can still serve (the lead's call, router plan v2 B-5a): a blocked plan's window is
 * left out while any other plan still serves, so one spent plan never turns the router's tile red; the detail's
 * accounts list shows that plan blocked. Only when every plan is blocked does the tile read blocked.
 */
export function cliProxyPoolWindows(accounts: readonly CliProxyUsageAccount[]): UsageWindow[] {
  const plans = new Map<string, CliProxyUsageAccount[]>();
  for (const account of accounts) {
    if (account.status === "disabled") {
      continue;
    }
    plans.set(account.plan, [...(plans.get(account.plan) ?? []), account]);
  }
  const windows: UsageWindow[] = [];
  for (const [plan, members] of plans) {
    const serving = members.filter((account) => account.status === "active");
    if (serving.length === 0) {
      const retries = members.map((account) => account.retryAt).filter((at): at is number => at !== undefined);
      const retryAt = retries.length > 0 ? Math.min(...retries) : undefined;
      windows.push({
        label: plan,
        usedPercent: 100,
        blocked: true,
        ...(retryAt !== undefined ? { retryAt, resetAt: retryAt } : {}),
      });
      continue;
    }
    let best: UsageWindow | undefined;
    for (const account of serving) {
      const own = tightest(account.windows);
      if (own && (!best || (own.blocked ? 101 : own.usedPercent) < (best.blocked ? 101 : best.usedPercent))) {
        best = own;
      }
    }
    if (best) {
      windows.push({
        label: plan,
        usedPercent: best.usedPercent,
        ...(best.resetAt !== undefined ? { resetAt: best.resetAt } : {}),
        ...(best.blocked ? { blocked: true, ...(best.retryAt !== undefined ? { retryAt: best.retryAt } : {}) } : {}),
      });
    }
  }
  const blockedPlans = windows.filter((window) => window.blocked).length;
  const shown = blockedPlans < plans.size ? windows.filter((window) => !window.blocked) : windows;
  return shown.toSorted((a, b) => (b.blocked ? 101 : b.usedPercent) - (a.blocked ? 101 : a.usedPercent));
}

/**
 * How often one account's windows are fetched through the router's quota plugin. That plugin calls the vendor's own usage endpoint on every fetch, with no cache. So a fetched
 * window is kept this long, as Arc's own Claude meter reads that endpoint (10-minute normal interval), while the cheap
 * credentials read still runs every 2 minutes. At most 6 vendor reads an hour per account.
 */
export const CLIPROXY_QUOTA_FETCH_FLOOR_MS = 10 * 60 * 1000;
const quotaFetched = new Map<string, { at: number; windows: UsageWindow[] }>();
/**
 * Transient in-process per-account metadata populated from the latest `GET /v8/management/credentials` response for
 * each router root:
 * - `codexAccountId`: Codex `ChatGPT-Account-Id` for multi-workspace `wham/usage` reads.
 * - `antigravityProjectId`: Antigravity GCP `project_id` for `v1internal:retrieveUserQuotaSummary` POSTs.
 * - `kimiDomain`: explicit Kimi host (`"ai"` or `"com"`) when the credential names one.
 * - `xaiUserId`: Grok/xAI `x-userid` header for `cli-chat-proxy.grok.com/v1/billing` reads.
 * - `routerAccountFallback`: router-reported status/signals from the same credentials read, used only for forgiving
 *   fallback on vendors without live verified accounts when HTTP 200 returns an unknown shape.
 *
 * Bounded in memory and cleared on test reset; NEVER persisted or exposed on snapshots, views, or disk.
 */
export type TransientRouterAccountHints = {
  codexAccountId?: string;
  antigravityProjectId?: string;
  kimiDomain?: "ai" | "com";
  xaiUserId?: string;
  routerAccountFallback?: Pick<CliProxyUsageAccount, "status" | "retryAt" | "windows" | "plan">;
};

const MAX_TRANSIENT_ROUTER_HINTS = 256;
const transientRouterAccountHints = new Map<string, Map<string, TransientRouterAccountHints>>();
/** How long a parsed Claude subscription tier (e.g. "Claude Max 20x") is cached in memory per router account. */
export const CLIPROXY_CLAUDE_PLAN_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/** How long a failed or unparseable Claude profile read is cached as a miss so refreshes do not hammer Anthropic. */
export const CLIPROXY_CLAUDE_PLAN_MISS_TTL_MS = 30 * 60 * 1000;
type TransientClaudePlanEntry = {
  at: number;
  plan: string | undefined;
  profile?: RouterAccountProfileData;
  lastWindows?: UsageWindow[];
  lastExtraUsageEnabled?: boolean;
};

const transientClaudePlans = new Map<string, TransientClaudePlanEntry>();

function transientRootKey(root: URL): string {
  return `${root.origin}${root.pathname}`;
}

function validTransientHeaderToken(value: unknown): string | undefined {
  const raw = text(value);
  return raw && raw.length <= 256 && !/[\r\n$]/u.test(raw) ? raw : undefined;
}

function validAntigravityProjectId(value: unknown): string | undefined {
  const raw = text(value);
  return raw && /^[A-Za-z0-9._:/-]{1,256}$/u.test(raw) ? raw : undefined;
}

function detectKimiDomain(entry: Record<string, unknown>): "ai" | "com" | undefined {
  const candidates = [entry.domain, entry.provider, entry.type, entry.id, entry.name]
    .map((candidate) => text(candidate)?.toLowerCase())
    .filter((value): value is string => Boolean(value));
  for (const raw of candidates) {
    if (raw === "ai" || raw === "kimi-ai" || raw === "kimi.ai" || raw.includes("kimi-ai") || raw.includes("kimi.ai")) {
      return "ai";
    }
  }
  for (const raw of candidates) {
    if (raw === "com" || raw === "kimi" || raw === "kimi-com" || raw === "kimi.com" || raw.includes("kimi.com")) {
      return "com";
    }
  }
  return undefined;
}

function extractXaiUserId(entry: Record<string, unknown>): string | undefined {
  const claims = isRecord(entry.id_token) ? entry.id_token : undefined;
  const metadata = isRecord(entry.metadata) ? entry.metadata : undefined;
  const oauth = isRecord(claims?.oauth) ? claims.oauth : isRecord(metadata?.oauth) ? metadata.oauth : undefined;
  const user = isRecord(entry.user)
    ? entry.user
    : isRecord(claims?.user)
      ? claims.user
      : isRecord(metadata?.user)
        ? metadata.user
        : undefined;
  for (const candidate of [
    entry.sub,
    entry.subject,
    entry.user_id,
    entry.userId,
    claims?.sub,
    claims?.subject,
    claims?.user_id,
    claims?.userId,
    metadata?.sub,
    metadata?.subject,
    metadata?.user_id,
    metadata?.userId,
    oauth?.sub,
    oauth?.subject,
    user?.sub,
    user?.id,
  ]) {
    const valid = validTransientHeaderToken(candidate);
    if (valid) {
      return valid;
    }
  }
  return undefined;
}

/** Populate transient in-process vendor hints from a `GET /v8/management/credentials` payload (never persisted). */
export function recordTransientRouterAccountHints(root: URL, payload: unknown, now = Date.now()): void {
  if (!isRecord(payload) || !Array.isArray(payload.files)) {
    return;
  }
  const parsedAccounts = parseCliProxyCredentials(payload, now) ?? [];
  const parsedByRef = new Map(parsedAccounts.map((account) => [account.ref, account]));
  const existingByRef = transientRouterAccountHints.get(transientRootKey(root));
  const byRef = new Map<string, TransientRouterAccountHints>();
  for (const entry of payload.files) {
    if (byRef.size >= MAX_TRANSIENT_ROUTER_HINTS) {
      break;
    }
    if (!isRecord(entry)) {
      continue;
    }
    const ref = text(entry.auth_index);
    const type = (text(entry.provider) ?? text(entry.type))?.toLowerCase();
    if (!ref || !type) {
      continue;
    }
    const signIn = text(entry.account_type) === "oauth";
    const hints: TransientRouterAccountHints = {};
    if (type === "codex" && signIn) {
      const claims = isRecord(entry.id_token) ? entry.id_token : undefined;
      const accountId = validTransientHeaderToken(claims?.chatgpt_account_id);
      if (accountId) {
        hints.codexAccountId = accountId;
      }
    } else if (type === "antigravity") {
      const metadata = isRecord(entry.metadata) ? entry.metadata : undefined;
      const projectId =
        validAntigravityProjectId(entry.project_id) ??
        validAntigravityProjectId(entry.projectId) ??
        validAntigravityProjectId(metadata?.project_id) ??
        validAntigravityProjectId(metadata?.projectId) ??
        existingByRef?.get(ref)?.antigravityProjectId;
      if (projectId) {
        hints.antigravityProjectId = projectId;
      }
    } else if (type === "kimi" || type === "kimi-ai" || type === "kimi-code" || type === "kimi-coding") {
      const domain = detectKimiDomain(entry);
      if (domain) {
        hints.kimiDomain = domain;
      }
    } else if (type === "xai" || type === "grok") {
      const userId = extractXaiUserId(entry);
      if (userId) {
        hints.xaiUserId = userId;
      }
    }
    const parsed = parsedByRef.get(ref);
    if (parsed) {
      hints.routerAccountFallback = {
        status: parsed.status,
        ...(parsed.retryAt !== undefined ? { retryAt: parsed.retryAt } : {}),
        windows: parsed.windows,
        plan: parsed.plan,
      };
    }
    if (Object.keys(hints).length > 0) {
      byRef.set(ref, hints);
    }
  }
  transientRouterAccountHints.set(transientRootKey(root), byRef);
}

/** Transient in-process lookup for per-account vendor hints from the latest credentials read on `root`. */
export function lookupTransientRouterAccountHints(root: URL, ref: string): TransientRouterAccountHints | undefined {
  return transientRouterAccountHints.get(transientRootKey(root))?.get(ref);
}

/** Cache an Antigravity `project_id` learned from `loadCodeAssist` in the bounded transient hint map. */
export function cacheTransientAntigravityProjectId(root: URL, ref: string, projectId: string): void {
  const valid = validAntigravityProjectId(projectId);
  const trimmedRef = text(ref);
  if (!valid || !trimmedRef) {
    return;
  }
  const key = transientRootKey(root);
  let byRef = transientRouterAccountHints.get(key);
  if (!byRef) {
    byRef = new Map();
    transientRouterAccountHints.set(key, byRef);
  }
  const existing = byRef.get(trimmedRef);
  if (!existing && byRef.size >= MAX_TRANSIENT_ROUTER_HINTS) {
    return;
  }
  byRef.set(trimmedRef, { ...existing, antigravityProjectId: valid });
}

/** Transient in-process lookup for Codex `ChatGPT-Account-Id` from the latest credentials read on `root`. */
export function lookupTransientCodexAccountId(root: URL, ref: string): string | undefined {
  return lookupTransientRouterAccountHints(root, ref)?.codexAccountId;
}

/**
 * Transient in-process lookup for a cached Claude tier read (`{ hit: true, plan }`). A cached miss carries
 * `plan: undefined` for `CLIPROXY_CLAUDE_PLAN_MISS_TTL_MS` so failing/rate-limited accounts do not re-hit
 * `/api/oauth/profile` on every refresh.
 */
export function lookupTransientClaudePlan(
  root: URL,
  ref: string,
  now: number,
):
  | {
      hit: true;
      at: number;
      plan: string | undefined;
      profile?: RouterAccountProfileData;
      lastWindows?: UsageWindow[];
      lastExtraUsageEnabled?: boolean;
    }
  | undefined {
  const trimmedRef = text(ref);
  if (!trimmedRef) {
    return undefined;
  }
  const key = `${transientRootKey(root)}\u0000${trimmedRef}`;
  const entry = transientClaudePlans.get(key);
  if (!entry) {
    return undefined;
  }
  const ttlMs = entry.plan !== undefined ? CLIPROXY_CLAUDE_PLAN_CACHE_TTL_MS : CLIPROXY_CLAUDE_PLAN_MISS_TTL_MS;
  if (now - entry.at >= ttlMs) {
    transientClaudePlans.delete(key);
    return undefined;
  }
  return {
    hit: true,
    at: entry.at,
    plan: entry.plan,
    ...(entry.profile ? { profile: entry.profile } : {}),
    ...(entry.lastWindows ? { lastWindows: entry.lastWindows } : {}),
    ...(entry.lastExtraUsageEnabled !== undefined ? { lastExtraUsageEnabled: entry.lastExtraUsageEnabled } : {}),
  };
}

/**
 * Update the cached usage baseline (windows and extra-usage state) for a router account without
 * extending its plan cache TTL, so the next read can spot a window reset or tier jump.
 */
export function updateTransientClaudePlanObservation(
  root: URL,
  ref: string,
  observation: { windows?: readonly UsageWindow[]; extraUsageEnabled?: boolean },
): void {
  const trimmedRef = text(ref);
  if (!trimmedRef) {
    return;
  }
  const key = `${transientRootKey(root)}\u0000${trimmedRef}`;
  const entry = transientClaudePlans.get(key);
  if (!entry) {
    return;
  }
  transientClaudePlans.set(key, {
    ...entry,
    ...(observation.windows ? { lastWindows: [...observation.windows] } : {}),
    ...(observation.extraUsageEnabled !== undefined ? { lastExtraUsageEnabled: observation.extraUsageEnabled } : {}),
  });
}

/**
 * Cache the parsed branded Claude tier string (and non-secret profile facts for `onboard.status`) — or `undefined`
 * to record a miss — in bounded process memory. Never persisted to disk or exposed on `usage.status`.
 */
export function cacheTransientClaudePlan(
  root: URL,
  ref: string,
  plan: string | undefined,
  now: number,
  profile?: RouterAccountProfileData,
  observation?: { windows?: readonly UsageWindow[]; extraUsageEnabled?: boolean },
): void {
  const trimmedRef = text(ref);
  if (!trimmedRef) {
    return;
  }
  const trimmedPlan = plan !== undefined ? text(plan) : undefined;
  const key = `${transientRootKey(root)}\u0000${trimmedRef}`;
  if (!transientClaudePlans.has(key) && transientClaudePlans.size >= MAX_TRANSIENT_ROUTER_HINTS) {
    const oldestKey = transientClaudePlans.keys().next().value;
    if (oldestKey !== undefined) {
      transientClaudePlans.delete(oldestKey);
    }
  }
  transientClaudePlans.set(key, {
    at: now,
    plan: trimmedPlan,
    ...(profile ? { profile } : {}),
    ...(observation?.windows ? { lastWindows: [...observation.windows] } : {}),
    ...(observation?.extraUsageEnabled !== undefined ? { lastExtraUsageEnabled: observation.extraUsageEnabled } : {}),
  });
}

/** Test isolation only. */
export function resetCliProxyQuotaCacheForTests(): void {
  quotaFetched.clear();
  transientRouterAccountHints.clear();
  transientClaudePlans.clear();
}

async function fetchQuotaWindowsAtFloor(params: {
  root: URL;
  managementKey: string;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  ref: string;
  now: number;
}): Promise<UsageWindow[]> {
  const key = `${params.root.href}\u0000${params.ref}`;
  const held = quotaFetched.get(key);
  if (held && params.now - held.at < CLIPROXY_QUOTA_FETCH_FLOOR_MS) {
    return held.windows;
  }
  const windows = await fetchQuotaWindows(params);
  quotaFetched.set(key, { at: params.now, windows });
  return windows;
}

async function fetchQuotaWindows(params: {
  root: URL;
  managementKey: string;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  ref: string;
}): Promise<UsageWindow[]> {
  try {
    const res = await requestCliProxyManagement({
      root: params.root,
      route: "quotaFetch",
      managementKey: params.managementKey,
      fetchFn: params.fetchFn,
      signal: params.signal,
      body: { auth_index: params.ref },
    });
    // 501: no quota plugin covers this account on this router (a plain CLIProxyAPI). Any other failure leaves the
    // account with its signals only; one account's quota never fails the tile.
    if (!res.ok) {
      return [];
    }
    return parseCliProxyQuotaFetch((await res.json().catch(() => null)) as unknown);
  } catch (error) {
    if (params.signal.aborted) {
      throw error;
    }
    return [];
  }
}

async function readCliProxyUsage(params: {
  routerRoot: string | undefined;
  managementKey: string;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  now: () => number;
  heldUntil?: () => number | undefined;
}): Promise<ProviderUsageSnapshot> {
  const now = params.now();
  const root = resolveCliProxyManagementRoot(params.routerRoot);
  if (!root) {
    return routerErrorSnapshot(
      buildUsageErrorSnapshot(CLIPROXY_PROVIDER_ID, "Router address refused for the management key"),
    );
  }
  const res = await requestCliProxyManagement({
    root,
    route: "credentials",
    managementKey: params.managementKey,
    fetchFn: params.fetchFn,
    signal: params.signal,
  });
  if (res.status === 401 || res.status === 403) {
    return managementKeyRejectedSnapshot(
      res.status,
      (await res.text().catch(() => "")).slice(0, 400),
      now,
      params.heldUntil?.(),
    );
  }
  if (!res.ok) {
    return routerErrorSnapshot(
      buildUsageHttpErrorSnapshot({ provider: CLIPROXY_PROVIDER_ID, status: res.status, response: res, now }),
    );
  }
  const rawPayload = (await res.json().catch(() => null)) as unknown;
  recordTransientRouterAccountHints(root, rawPayload, now);
  const parsed = parseCliProxyCredentials(rawPayload, now);
  if (!parsed) {
    return routerErrorSnapshot(buildUsageErrorSnapshot(CLIPROXY_PROVIDER_ID, "Unsupported response shape"));
  }
  // The quota plugin is asked only for an account it covers, and only for windows the vendor's own signals lack.
  const accounts: CliProxyUsageAccount[] = await Promise.all(
    parsed.map(async ({ supportsQuota, ...account }) => {
      if (!supportsQuota || account.windows.length > 0 || account.status === "disabled") {
        return account;
      }
      const fetched = await fetchQuotaWindowsAtFloor({
        root,
        managementKey: params.managementKey,
        fetchFn: params.fetchFn,
        signal: params.signal,
        ref: account.ref,
        now,
      });
      return fetched.length > 0
        ? servingGroupsLift({ ...account, windows: settlePassedWindows(fetched, now) })
        : account;
    }),
  );
  return {
    provider: CLIPROXY_PROVIDER_ID,
    displayName: CLIPROXY_USAGE_LABEL,
    windows: cliProxyPoolWindows(accounts),
  };
}

/** A failed read keeps the router's standard snapshot so its problem shows cleanly. */
function routerErrorSnapshot(snapshot: ProviderUsageSnapshot): ProviderUsageSnapshot {
  return { ...snapshot, displayName: CLIPROXY_USAGE_LABEL };
}

/**
 * The router refused the management key (401), or refuses this address (403: banned after wrong keys, or remote
 * management off). Its own state, never "Update API key" (that names the chat client key): the tile stays and says
 * the management key was rejected. Core holds the key (`gateway/router-panel/management-hold.ts`, shared with the
 * declaration read) so Arc never walks the address into a ban; the snapshot's `retryAt` is that hold.
 */
export function managementKeyRejectedFields(
  status: 401 | 403,
  body: string,
  now: number,
  heldUntil: number | undefined,
): Pick<ProviderUsageSnapshot, "provider" | "displayName" | "windows" | "error" | "issue" | "refreshIssue"> {
  const banned = status === 403 && /banned/iu.test(body);
  const message = banned
    ? "CLIProxyAPI has locked this address out of its management API after wrong management keys. Link the right key in the router's panel on Accounts; Arc waits for the lock to lift before it reads usage again."
    : "CLIProxyAPI refused the management key linked in its router panel. Link the right key on Accounts; Arc reads usage again as soon as the key changes, and won't retry this one so the router doesn't lock this address out.";
  const issue = {
    reason: "auth" as const,
    severity: "error" as const,
    title: "Management key rejected",
    message,
    action: "review_setup" as const,
    actionLabel: "Open Accounts",
    detail: `HTTP ${status}`,
    attention: true,
  };
  return {
    provider: CLIPROXY_PROVIDER_ID,
    displayName: CLIPROXY_USAGE_LABEL,
    windows: [],
    error: "Management key rejected",
    issue,
    refreshIssue: {
      message: "Management key rejected",
      observedAt: now,
      ...(heldUntil !== undefined ? { retryAt: heldUntil } : {}),
      issue,
    },
  };
}

function managementKeyRejectedSnapshot(
  status: 401 | 403,
  body: string,
  now: number,
  heldUntil: number | undefined,
): ProviderUsageSnapshot {
  return routerErrorSnapshot(managementKeyRejectedFields(status, body, now, heldUntil));
}

/** The `fetchUsageSnapshot` hook: `token` is the management key, `routerRoot` the root it was linked on. */
export async function fetchCliProxyUsageSnapshot(ctx: {
  token: string;
  routerRoot?: string;
  routerManagementHeldUntil?: () => number | undefined;
  timeoutMs: number;
  fetchFn: typeof fetch;
  now?: () => number;
}): Promise<ProviderUsageSnapshot> {
  try {
    // The deadline covers every read, reply bodies included.
    return await withTimeout(
      (signal) =>
        readCliProxyUsage({
          routerRoot: ctx.routerRoot,
          managementKey: ctx.token,
          fetchFn: ctx.fetchFn,
          signal,
          now: ctx.now ?? Date.now,
          heldUntil: ctx.routerManagementHeldUntil,
        }),
      { timeoutMs: ctx.timeoutMs, label: "CLIProxyAPI usage" },
    );
  } catch (error) {
    // A redirect, a timeout or a network failure: the message only (it names the URL, never a header).
    return routerErrorSnapshot(
      buildUsageErrorSnapshot(CLIPROXY_PROVIDER_ID, error instanceof Error ? error.message : String(error)),
    );
  }
}
