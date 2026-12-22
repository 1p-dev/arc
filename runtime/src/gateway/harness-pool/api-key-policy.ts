/**
 * Account-pool binding and model-allowlist policy for plain `completions` API keys.
 *
 * Single source of truth shared by `harness-pool/pool.ts`, the OpenAI and Anthropic
 * protocol-proxy surfaces, and `GET /proxy/usage`:
 * - Harness seat keys (`resolveHarnessCaller`) are left to `resolveEffectiveHarnessPool`'s
 *   4 tiers (`session -> project -> agent -> harness`), untouched.
 * - Unbound plain keys (`poolId: null`) keep today's Default Pool behaviour.
 * - Bound plain keys (`poolId !== null`) fail closed whenever the key record or `routing.db`
 *   cannot be read, the bound pool was deleted, or the pool disables `chat` — never falling
 *   through to Default Pool or ambient/environment credentials.
 */

import { emptyFailClosedPool } from "../../agents/routing/active-pool.js";
import { isPoolFenceSeen, isRoutingStoreAvailable } from "../../agents/routing/pool-fence-seen.js";
import {
  type AccountPool,
  DEFAULT_ACCOUNT_POOL_ID,
  UNREADABLE_ACCOUNT_POOL_ID,
  readAccountPool,
} from "../../agents/routing/pools-store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { type ApiKeyRecord, type StrictApiKeyReadResult, readLiveApiKeyByIdStrict } from "../api-keys-store.js";
import { type HarnessCaller, resolveHarnessCaller } from "./caller.js";
import { resolveEffectiveHarnessPool } from "./effective-pool.js";

const log = createSubsystemLogger("gateway/api-key-policy");

export type ResolvedApiKeyPool =
  | { bound: false }
  | { bound: true; status: "unreadable"; poolId: string }
  | { bound: true; status: "missing"; poolId: string; pool: AccountPool }
  | { bound: true; status: "chat_disabled"; poolId: string; pool: AccountPool }
  | { bound: true; status: "unseeded_default"; poolId: string }
  | { bound: true; status: "ok"; poolId: string; pool: AccountPool };

export type ResolvedApiKeyPolicy =
  | { ok: false; reason: "unreadable" }
  | { ok: true; isHarness: true }
  | {
      ok: true;
      isHarness: false;
      pool: ResolvedApiKeyPool;
      allowedModels: ReadonlySet<string> | null;
    };

export type ApiKeyPolicyDeps = {
  caller?: HarnessCaller | null;
  readLiveKeyStrict?: (id: string) => StrictApiKeyReadResult;
  readPool?: (poolId: string) => AccountPool | undefined;
  isPoolFenceSeen?: () => boolean;
  isRoutingStoreAvailable?: () => boolean;
};

/**
 * Resolve a plain API key's pool binding and optional model allowlist.
 *
 * Read faults on `api_keys` or `routing.db` (including an unreadable handle where
 * `isRoutingStoreAvailable()` is false) and keys revoked/expired after auth all fail
 * closed (`unreadable`), and a missing or chat-disabled bound pool never falls through
 * to Default Pool.
 */
export function resolveApiKeyPolicy(apiKeyId: string | undefined, deps: ApiKeyPolicyDeps = {}): ResolvedApiKeyPolicy {
  const keyId = apiKeyId?.trim();
  if (!keyId) {
    return { ok: true, isHarness: false, pool: { bound: false }, allowedModels: null };
  }
  const harnessCaller = deps.caller !== undefined ? deps.caller : resolveHarnessCaller(keyId);
  if (harnessCaller) {
    return { ok: true, isHarness: true };
  }

  let keyRead: StrictApiKeyReadResult;
  try {
    keyRead = (deps.readLiveKeyStrict ?? readLiveApiKeyByIdStrict)(keyId);
  } catch (error) {
    log.warn(`evt=api-key-policy-key-unread key=${keyId} error=${String(error)}`);
    return { ok: false, reason: "unreadable" };
  }
  if (keyRead.status === "inactive") {
    return { ok: false, reason: "unreadable" };
  }
  if (keyRead.status === "absent") {
    return { ok: true, isHarness: false, pool: { bound: false }, allowedModels: null };
  }
  const record: ApiKeyRecord = keyRead.record;

  const allowedModels = record.allowedModels === null ? null : new Set(record.allowedModels);
  const rawPoolId = record.poolId?.trim().toLowerCase() || null;
  if (!rawPoolId) {
    return { ok: true, isHarness: false, pool: { bound: false }, allowedModels };
  }

  const readPool = deps.readPool ?? readAccountPool;
  let existing: AccountPool | undefined;
  try {
    existing = readPool(rawPoolId);
  } catch (error) {
    log.warn(`evt=api-key-policy-pool-unread key=${keyId} pool=${rawPoolId} error=${String(error)}`);
    return {
      ok: true,
      isHarness: false,
      pool: { bound: true, status: "unreadable", poolId: rawPoolId },
      allowedModels,
    };
  }

  if (existing) {
    if (existing.disabledKinds?.chat === true) {
      return {
        ok: true,
        isHarness: false,
        pool: { bound: true, status: "chat_disabled", poolId: existing.id, pool: existing },
        allowedModels,
      };
    }
    return {
      ok: true,
      isHarness: false,
      pool: { bound: true, status: "ok", poolId: existing.id, pool: existing },
      allowedModels,
    };
  }

  // `readAccountPool` returns `undefined` when `routing.db` cannot be opened (no handle),
  // so check store availability before treating an absent pool as deleted.
  const storeAvailable = (deps.isRoutingStoreAvailable ?? isRoutingStoreAvailable)();
  if (!storeAvailable) {
    if (rawPoolId !== DEFAULT_ACCOUNT_POOL_ID || (deps.isPoolFenceSeen ?? isPoolFenceSeen)()) {
      return {
        ok: true,
        isHarness: false,
        pool: { bound: true, status: "unreadable", poolId: rawPoolId },
        allowedModels,
      };
    }
  }

  if (rawPoolId === DEFAULT_ACCOUNT_POOL_ID) {
    return {
      ok: true,
      isHarness: false,
      pool: { bound: true, status: "unseeded_default", poolId: DEFAULT_ACCOUNT_POOL_ID },
      allowedModels,
    };
  }

  return {
    ok: true,
    isHarness: false,
    pool: { bound: true, status: "missing", poolId: rawPoolId, pool: emptyFailClosedPool(rawPoolId) },
    allowedModels,
  };
}

export type ResolvedProxyCallerPolicy = {
  caller: HarnessCaller | undefined;
  /** Active pool id to pass into `ProtocolProxyCaller.poolId` (`undefined` when unbound). */
  poolId?: string;
  /** Canonical `provider/model` allowlist for plain API keys (`undefined` when unrestricted). */
  allowedModels?: ReadonlySet<string>;
  /** True when the key or its bound pool could not be read (fail closed with 503). */
  unreadable: boolean;
  /** When set, POST inference routes fail closed immediately with 503 (deleted/disabled/unreadable bound pool). */
  inferenceBlockReason?: string;
  /** True when a bound plain key's pool is missing or disables chat, so `GET .../models` returns empty. */
  emptyModelList?: boolean;
};

/**
 * Resolve the effective pool and model allowlist for any protocol-proxy caller:
 * harness seat keys keep `resolveEffectiveHarnessPool`'s 4-tier resolution, while plain
 * API keys take their stored `poolId` and `allowedModels`.
 */
export function resolveProxyCallerPolicy(params: {
  apiKeyId: string | undefined;
  cfg: PlayerOneConfig | undefined;
  caller?: HarnessCaller;
}): ResolvedProxyCallerPolicy {
  const caller = params.caller ?? resolveHarnessCaller(params.apiKeyId);
  if (caller?.harness) {
    const effective = resolveEffectiveHarnessPool({
      harness: caller.harness,
      scope: {
        ...(caller.sessionPoolId ? { sessionPoolId: caller.sessionPoolId } : {}),
        ...(caller.sessionPoolAssignedBy ? { sessionPoolAssignedBy: caller.sessionPoolAssignedBy } : {}),
        ...(caller.sessionPoolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
        ...(caller.sessionPoolProofUnreadable ? { sessionPoolProofUnreadable: true as const } : {}),
        ...(caller.projectId ? { projectId: caller.projectId } : {}),
        ...(caller.agentId ? { agentId: caller.agentId } : {}),
      },
      ...(params.cfg ? { cfg: params.cfg } : {}),
    });
    if (effective.unreadable) {
      return {
        caller,
        poolId: effective.poolId ?? UNREADABLE_ACCOUNT_POOL_ID,
        unreadable: true,
      };
    }
    return {
      caller,
      ...(effective.source === "legacy" ? {} : { poolId: effective.poolId }),
      unreadable: false,
    };
  }

  const policy = resolveApiKeyPolicy(params.apiKeyId, { caller: caller ?? null });
  if (!policy.ok) {
    return {
      caller,
      poolId: UNREADABLE_ACCOUNT_POOL_ID,
      allowedModels: new Set(),
      unreadable: true,
      inferenceBlockReason: "This API key's pool policy could not be read.",
    };
  }
  if (policy.isHarness) {
    return { caller, unreadable: false };
  }

  const allowedModels = policy.allowedModels ?? undefined;
  if (!policy.pool.bound) {
    return {
      caller,
      ...(allowedModels ? { allowedModels } : {}),
      unreadable: false,
    };
  }
  switch (policy.pool.status) {
    case "unreadable":
      return {
        caller,
        poolId: UNREADABLE_ACCOUNT_POOL_ID,
        ...(allowedModels ? { allowedModels } : {}),
        unreadable: true,
        inferenceBlockReason: `Account pool "${policy.pool.poolId}" is temporarily unavailable.`,
      };
    case "missing":
      return {
        caller,
        poolId: policy.pool.poolId,
        ...(allowedModels ? { allowedModels } : {}),
        unreadable: false,
        emptyModelList: true,
        inferenceBlockReason: `Account pool "${policy.pool.poolId}" no longer exists; this API key is blocked.`,
      };
    case "chat_disabled":
      return {
        caller,
        poolId: policy.pool.poolId,
        ...(allowedModels ? { allowedModels } : {}),
        unreadable: false,
        emptyModelList: true,
        inferenceBlockReason: `Account pool "${policy.pool.poolId}" has chat disabled.`,
      };
    case "unseeded_default":
    case "ok":
      return {
        caller,
        poolId: policy.pool.poolId,
        ...(allowedModels ? { allowedModels } : {}),
        unreadable: false,
      };
  }
}

/** Return the 403 refusal message when `canonicalModelId` is outside the key's allowlist. */
export function apiKeyModelRefusal(
  allowedModels: ReadonlySet<string> | undefined,
  canonicalModelId: string,
): string | undefined {
  if (!allowedModels) {
    return undefined;
  }
  return allowedModels.has(canonicalModelId)
    ? undefined
    : `This API key is not allowed to use model "${canonicalModelId}".`;
}
