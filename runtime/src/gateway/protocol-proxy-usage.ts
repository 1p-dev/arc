/**
 * Read-only, PII-redacted pool usage endpoint for live `completions` API key holders:
 * `GET /proxy/usage`.
 *
 * Security & operational invariants:
 * - Authenticated strictly by a live plain `completions` `ek_` key (`allowGatewayAuth: false`;
 *   seat keys, MCP keys, service keys, and gateway tokens are refused).
 * - Strictly scoped to the calling key's own pool (bound `poolId`, or Default Pool when unbound);
 *   never leaks accounts from other pools, and fails closed (`404` on deleted bound pool, `503` on
 *   unreadable key/routing store) rather than falling back to Default Pool.
 * - Strictly read-only & cached: calls `loadProviderUsageSummaryCached({ force: false })`, never
 *   triggers `force: true` refreshes, never writes cooldowns (`reconcileProviderUsageCooldowns`),
 *   and never includes machine `harnessSignIns()`.
 * - Strict allow-list redaction: never returns `profileId`, `accountLabel` (emails), `accountId`,
 *   `viaRef`, `viaLabel`, raw `error` / `refreshIssue`, `balance`, or credit currency figures.
 */

import type { ServerResponse } from "node:http";
import { isPoolFenceSeen, isRoutingStoreAvailable } from "../agents/routing/pool-fence-seen.js";
import {
  type AccountPool,
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  isPoolListFenced,
  readAccountPool,
} from "../agents/routing/pools-store.js";
import { loadProviderUsageSummaryCached } from "../infra/provider-usage.js";
import type {
  ProviderUsageAccountStatus,
  ProviderUsageSnapshot,
  UsageSummary,
  UsageWindow,
} from "../infra/provider-usage.types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { type ApiKeyPolicyDeps, resolveApiKeyPolicy } from "./harness-pool/api-key-policy.js";
import { sendJson } from "./http-common.js";
import { sendProtocolError } from "./protocol-proxy-http-errors.js";

const log = createSubsystemLogger("gateway/protocol-proxy-usage");

export const PROXY_USAGE_PATH = "/proxy/usage";

export type RedactedProxyUsageWindow = {
  label: string;
  usedPercent: number;
  resetAt?: number;
  accountWide?: boolean;
  blocked?: boolean;
  retryAt?: number;
};

export type RedactedProxyUsageLimitReached = {
  label: string;
  resetAt?: number;
};

export type RedactedProxyUsageAccount = {
  index: number;
  provider: string;
  status: ProviderUsageAccountStatus;
  stale: boolean;
  observedAt?: number;
  lastSuccessAt?: number;
  windows: RedactedProxyUsageWindow[];
  limitsReached: RedactedProxyUsageLimitReached[];
  extraUsageCanServe: boolean;
};

export type ProxyUsageResponse = {
  updatedAt: number;
  pool: {
    id: string;
    name: string;
    status: "ok" | "chat_disabled";
    accountCount: number;
  };
  accounts: RedactedProxyUsageAccount[];
};

export type ProxyUsageDeps = {
  policyDeps?: ApiKeyPolicyDeps;
  readPool?: (poolId: string) => AccountPool | undefined;
  isPoolFenceSeen?: () => boolean;
  isRoutingStoreAvailable?: () => boolean;
  isPoolListFenced?: (poolId?: string) => boolean;
  loadUsageSummary?: (opts: { force: false }) => Promise<UsageSummary>;
};

function redactWindow(window: UsageWindow): RedactedProxyUsageWindow {
  return {
    label: window.label,
    usedPercent: window.usedPercent,
    ...(typeof window.resetAt === "number" && Number.isFinite(window.resetAt) ? { resetAt: window.resetAt } : {}),
    ...(window.accountWide !== undefined ? { accountWide: window.accountWide } : {}),
    ...(window.blocked !== undefined ? { blocked: window.blocked } : {}),
    ...(typeof window.retryAt === "number" && Number.isFinite(window.retryAt) ? { retryAt: window.retryAt } : {}),
  };
}

function redactSnapshot(snapshot: ProviderUsageSnapshot, index: number): RedactedProxyUsageAccount {
  return {
    index,
    provider: snapshot.provider,
    status: snapshot.status ?? "active",
    stale: snapshot.stale === true,
    ...(typeof snapshot.observedAt === "number" && Number.isFinite(snapshot.observedAt)
      ? { observedAt: snapshot.observedAt }
      : {}),
    ...(typeof snapshot.lastSuccessAt === "number" && Number.isFinite(snapshot.lastSuccessAt)
      ? { lastSuccessAt: snapshot.lastSuccessAt }
      : {}),
    windows: snapshot.windows.map(redactWindow),
    limitsReached: (snapshot.limitsReached ?? []).map((entry) => ({
      label: entry.label,
      ...(typeof entry.resetAt === "number" && Number.isFinite(entry.resetAt) ? { resetAt: entry.resetAt } : {}),
    })),
    extraUsageCanServe: snapshot.extraUsage?.canServe === true,
  };
}

type ResolvedUsagePool =
  | { ok: false; status: 403 | 404 | 503; message: string }
  | {
      ok: true;
      id: string;
      name: string;
      status: "ok" | "chat_disabled";
      /** Ordered profile IDs in the pool, or `null` only on an unseeded pool-less install. */
      accountOrder: readonly string[] | null;
    };

function resolveUsagePoolForKey(apiKeyId: string, deps: ProxyUsageDeps): ResolvedUsagePool {
  const policy = resolveApiKeyPolicy(apiKeyId, deps.policyDeps);
  if (!policy.ok) {
    return { ok: false, status: 503, message: "This API key's pool policy is temporarily unavailable." };
  }
  if (policy.isHarness) {
    return { ok: false, status: 403, message: "Seat keys cannot read pool usage." };
  }

  if (policy.pool.bound) {
    switch (policy.pool.status) {
      case "unreadable":
        return {
          ok: false,
          status: 503,
          message: `Account pool "${policy.pool.poolId}" is temporarily unavailable.`,
        };
      case "missing":
        return {
          ok: false,
          status: 404,
          message: `Bound account pool "${policy.pool.poolId}" does not exist.`,
        };
      case "chat_disabled":
        return {
          ok: true,
          id: policy.pool.pool.id,
          name: policy.pool.pool.name,
          status: "chat_disabled",
          accountOrder: policy.pool.pool.accountOrder,
        };
      case "ok":
        return {
          ok: true,
          id: policy.pool.pool.id,
          name: policy.pool.pool.name,
          status: "ok",
          accountOrder: policy.pool.pool.accountOrder,
        };
      case "unseeded_default":
        return {
          ok: true,
          id: DEFAULT_ACCOUNT_POOL_ID,
          name: DEFAULT_ACCOUNT_POOL_NAME,
          status: "ok",
          accountOrder: null,
        };
    }
  }

  // Unbound plain completions key: strictly Default Pool.
  const readPool = deps.readPool ?? readAccountPool;
  let defaultPool: AccountPool | undefined;
  try {
    defaultPool = readPool(DEFAULT_ACCOUNT_POOL_ID);
  } catch (error) {
    log.warn(`evt=proxy-usage-default-pool-unread key=${apiKeyId} error=${String(error)}`);
    return { ok: false, status: 503, message: "Default account pool is temporarily unavailable." };
  }
  if (defaultPool) {
    return {
      ok: true,
      id: defaultPool.id,
      name: defaultPool.name,
      status: defaultPool.disabledKinds?.chat === true ? "chat_disabled" : "ok",
      accountOrder: defaultPool.accountOrder,
    };
  }
  const storeAvailable = (deps.isRoutingStoreAvailable ?? isRoutingStoreAvailable)();
  if (!storeAvailable && (deps.isPoolFenceSeen ?? isPoolFenceSeen)()) {
    return { ok: false, status: 503, message: "Default account pool is temporarily unavailable." };
  }
  if ((deps.isPoolListFenced ?? isPoolListFenced)(undefined)) {
    return {
      ok: true,
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      status: "ok",
      accountOrder: [],
    };
  }
  return {
    ok: true,
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: DEFAULT_ACCOUNT_POOL_NAME,
    status: "ok",
    accountOrder: null,
  };
}

export async function handleProtocolProxyUsageRequest(
  res: ServerResponse,
  opts: { apiKeyId: string; deps?: ProxyUsageDeps },
): Promise<void> {
  const deps = opts.deps ?? {};
  const resolvedPool = resolveUsagePoolForKey(opts.apiKeyId, deps);
  if (!resolvedPool.ok) {
    sendProtocolError(res, resolvedPool.status, resolvedPool.message);
    return;
  }

  let summary: UsageSummary;
  try {
    const loader = deps.loadUsageSummary ?? ((o: { force: false }) => loadProviderUsageSummaryCached(o));
    summary = await loader({ force: false });
  } catch (error) {
    log.warn(`evt=proxy-usage-summary-failed key=${opts.apiKeyId} error=${String(error)}`);
    sendProtocolError(res, 503, "Usage summary is temporarily unavailable.");
    return;
  }

  const matched: ProviderUsageSnapshot[] = [];
  if (resolvedPool.accountOrder !== null) {
    const byProfileId = new Map<string, ProviderUsageSnapshot>();
    for (const snapshot of summary.providers) {
      if (snapshot.profileId && !byProfileId.has(snapshot.profileId)) {
        byProfileId.set(snapshot.profileId, snapshot);
      }
    }
    const seen = new Set<string>();
    for (const profileId of resolvedPool.accountOrder) {
      if (seen.has(profileId)) {
        continue;
      }
      seen.add(profileId);
      const snapshot = byProfileId.get(profileId);
      if (snapshot) {
        matched.push(snapshot);
      }
    }
  } else {
    for (const snapshot of summary.providers) {
      matched.push(snapshot);
    }
  }

  const accounts = matched.map((snapshot, index) => redactSnapshot(snapshot, index));
  const payload: ProxyUsageResponse = {
    updatedAt: summary.updatedAt,
    pool: {
      id: resolvedPool.id,
      name: resolvedPool.name,
      status: resolvedPool.status,
      accountCount: resolvedPool.accountOrder !== null ? new Set(resolvedPool.accountOrder).size : accounts.length,
    },
    accounts,
  };

  res.setHeader("Cache-Control", "private, max-age=30");
  sendJson(res, 200, payload);
}
