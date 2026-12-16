/**
 * Payer-affinity helpers for `@profileId`-pinned model refs and migrated router choices.
 *
 * When a saved choice or session pin carries `@<viaProfileId>` from a router connection,
 * resolution and failover may rotate among sibling `:via:` accounts of that SAME router
 * connection serving the same upstream provider and model, but MUST NEVER widen onto a
 * same-upstream direct account or a different router connection.
 */

import { isOperatorDisableActive } from "../../canon/availability.js";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import type { EffortLevel } from "../../catalog/curated-models.js";
import { curatedProviderAccount } from "../../catalog/curated-models.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { isVirtualAccountProfileId, parseVirtualAccountProfileId } from "../providers/virtual-account-adapter.js";
import { DEFAULT_ACCOUNT_POOL_ID, isPoolListFenced, readAccountPool } from "../routing/pools-store.js";
import { accountUsableInArc } from "./account-use-refusal.js";
import type { AuthProfileStore } from "./types.js";
import { isVirtualAccountCredential, virtualAccountServesModel } from "./virtual-account-fields.js";

export type ParsedPinnedModelOverride = {
  /** Bare model string (or `provider/model`) with any trailing `[thinking]` and `@profileId` stripped. */
  model: string;
  /** Optional explicit `@profileId` suffix extracted from the entry. */
  profileId?: string;
  /** Optional valid trailing `[thinking]` level. */
  thinking?: EffortLevel;
};

/**
 * Parse a stored model override or ref carrying optional `@profileId` and `[thinking]`
 * suffixes using the canonical `canon/chain-entry.ts` + `model-ref-profile.ts` grammar.
 */
export function parsePinnedModelOverride(raw: string): ParsedPinnedModelOverride {
  const { ref, thinking, invalidThinking } = splitTrailingThinkingLevel(raw);
  const candidate = invalidThinking === undefined ? ref.trim() : raw.trim();
  const { model, profile } = splitTrailingAuthProfile(candidate);
  const cleanModel = model.trim();
  const profileId = profile?.trim() || undefined;
  return {
    model: cleanModel,
    ...(profileId ? { profileId } : {}),
    ...(invalidThinking === undefined && thinking ? { thinking } : {}),
  };
}

/**
 * Resolve the strict payer-affinity profile set for one pinned `@profileId`.
 *
 * - If `profileId` is a synced `:via:` virtual account and `includeSameConnectionSiblings`
 *   is true, returns `profileId` followed by any other synced `:via:` accounts belonging to
 *   the EXACT SAME `via.connectionProfileId` and normalized upstream `provider` that serve
 *   `modelId`. Direct accounts and other router connections are NEVER included.
 * - Otherwise (direct account, missing profile, or single-account pin), returns `[profileId]`
 *   so downstream ordering fails closed rather than widening payers.
 */
/**
 * Whether a sibling may take a pinned account's turn: only one Arc may use now. One off in Arc, one the operator turned
 * off, or one the router has switched off never joins: rotating onto it would reach an account someone stopped (Use in
 * Arc 03 row 8).
 */
function siblingMayJoin(store: AuthProfileStore, profileId: string, now: number): boolean {
  if (!accountUsableInArc(store, profileId)) {
    return false;
  }
  if (isOperatorDisableActive(store.operatorDisabled?.[profileId], now)) {
    return false;
  }
  const cred = store.profiles[profileId];
  return !(isVirtualAccountCredential(cred) && cred.display?.status === "disabled_upstream");
}

export function resolvePayerAffinityProfiles(params: {
  store: AuthProfileStore | null | undefined;
  profileId: string;
  provider: string;
  modelId?: string;
  includeSameConnectionSiblings?: boolean;
  /** Optional active pool id: on pooled installs, sibling expansion stays strictly inside this pool (or Default when omitted). */
  poolId?: string;
  now?: number;
}): string[] {
  const pinned = params.profileId.trim();
  if (!pinned) {
    return [];
  }
  if (!params.includeSameConnectionSiblings || !params.store?.profiles) {
    return [pinned];
  }
  const cred = params.store.profiles[pinned];
  if (!cred || !isVirtualAccountCredential(cred)) {
    return [pinned];
  }
  const targetConn = cred.via.connectionProfileId;
  const targetProvider = normalizeProviderIdForAuth(params.provider || cred.provider);
  // A vendor whose terms rule out automated account rotation (its catalogue's `account.noAccountRotation`, D-1126 for
  // Google Antigravity) gets none: the turn fails over to the next model instead, and the person picks the account.
  if (curatedProviderAccount(targetProvider)?.noAccountRotation === true) {
    return [pinned];
  }
  let poolMembers: ReadonlySet<string> | undefined;
  if (isPoolListFenced(params.poolId)) {
    const targetPoolId = params.poolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID;
    let accountOrder: readonly string[] | undefined;
    try {
      accountOrder = readAccountPool(targetPoolId)?.accountOrder;
    } catch {
      // Unreadable pool fails closed below (no sibling expansion; order.ts intersection yields empty).
    }
    if (!accountOrder?.includes(pinned)) {
      return [pinned];
    }
    poolMembers = new Set(accountOrder);
  }
  const out: string[] = [pinned];
  const seen = new Set<string>([pinned]);
  const now = params.now ?? Date.now();
  for (const [id, candidate] of Object.entries(params.store.profiles)) {
    if (seen.has(id) || !isVirtualAccountCredential(candidate)) {
      continue;
    }
    if (poolMembers && !poolMembers.has(id)) {
      continue;
    }
    if (candidate.via.connectionProfileId !== targetConn) {
      continue;
    }
    if (normalizeProviderIdForAuth(candidate.provider) !== targetProvider) {
      continue;
    }
    if (params.modelId && !virtualAccountServesModel(candidate, params.modelId)) {
      continue;
    }
    if (!siblingMayJoin(params.store, id, now)) {
      continue;
    }
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Expand and deduplicate a list of pinned profile IDs while preserving order and
 * strictly bounding any sibling expansion to each virtual account's own router connection
 * and (on pooled installs) the active pool.
 */
export function resolvePayerAffinityProfilesForSet(params: {
  store: AuthProfileStore | null | undefined;
  profileIds: readonly string[];
  provider: string;
  modelId?: string;
  includeSameConnectionSiblings?: boolean;
  /** Optional active pool id: on pooled installs, sibling expansion stays strictly inside this pool (or Default when omitted). */
  poolId?: string;
}): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of params.profileIds) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  if (!params.includeSameConnectionSiblings || out.length === 0) {
    return out;
  }
  const expanded: string[] = [...out];
  for (const id of out) {
    const siblings = resolvePayerAffinityProfiles({
      store: params.store,
      profileId: id,
      provider: params.provider,
      modelId: params.modelId,
      includeSameConnectionSiblings: true,
      ...(params.poolId ? { poolId: params.poolId } : {}),
    });
    for (const sibling of siblings) {
      if (!seen.has(sibling)) {
        seen.add(sibling);
        expanded.push(sibling);
      }
    }
  }
  return expanded;
}

/**
 * Resolve the allowed profile fence for a session/turn hand pin (`@profileId`,
 * `authProfileOverrideSource: "user"`), honouring D-1201, D-1207 and review-956 P1-3:
 *
 * - Providers marked `noAccountRotation` (e.g. Google Antigravity, D-1126) stay
 *   confined to `[pinned]` and never rotate to another account.
 * - When the session has an active pool fence (`isPoolListFenced(poolId)` —
 *   every named pool, and Default Pool once created):
 *     - If `pinned` belongs to that pool, return the pool's own accounts, the
 *       pin first, less router copies the router switched off
 *       (`disabled_upstream`). The order then intersects `allowedProfiles` with
 *       the pool's list and applies `routableFor: "chat"` + `named: [pinned]`:
 *       healthy routable siblings in the same pool (direct or `:via:`) can take
 *       over at a limit, while accounts outside the pool, `only-when-picked`, or
 *       switched-off remain excluded.
 *     - If the pool is missing/unreadable or `pinned` is outside the pool,
 *       return `[pinned]` so `order.ts`'s strict pool intersection fails closed
 *       for both named pools and Default Pool.
 * - On pool-less installs (`!isPoolListFenced(poolId)`), preserve the pre-pool
 *   payer-affinity behaviour (`resolvePayerAffinityProfiles`).
 */
export function resolvePinnedTurnAllowedProfiles(params: {
  store: AuthProfileStore | null | undefined;
  profileId: string;
  provider: string;
  modelId?: string;
  poolId?: string;
  now?: number;
}): string[] | undefined {
  const pinned = params.profileId.trim();
  if (!pinned) {
    return undefined;
  }
  const cred = params.store?.profiles?.[pinned];
  const targetProvider = normalizeProviderIdForAuth(params.provider || cred?.provider || "");
  if (curatedProviderAccount(targetProvider)?.noAccountRotation === true) {
    return [pinned];
  }
  if (!isPoolListFenced(params.poolId)) {
    return resolvePayerAffinityProfiles({
      store: params.store,
      profileId: pinned,
      provider: params.provider,
      ...(params.modelId ? { modelId: params.modelId } : {}),
      includeSameConnectionSiblings: true,
      ...(params.now !== undefined ? { now: params.now } : {}),
    });
  }
  const targetPoolId = params.poolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID;
  let accountOrder: readonly string[] | undefined;
  try {
    accountOrder = readAccountPool(targetPoolId)?.accountOrder;
  } catch {
    // Unreadable pool fails closed below.
  }
  if (!accountOrder?.includes(pinned)) {
    return [pinned];
  }
  // The pool's own accounts, the pin first, less router copies the router itself switched off: base's pin dropped those
  // through `siblingMayJoin`, and the pool's order keeps them (#1211 review P2-1; the unpinned order's same gap is its
  // own item). The order applies the rest of the fence: routable for chat, the switches, cooldowns.
  const store = params.store;
  const offInRouter = (id: string) => {
    const candidate = store?.profiles?.[id];
    return isVirtualAccountCredential(candidate) && candidate.display?.status === "disabled_upstream";
  };
  return [pinned, ...accountOrder.filter((id) => id !== pinned && !offInRouter(id))];
}

/**
 * Resolve the effective payer-affinity `@profileId` pin from a session entry's
 * `modelOverride` + `authProfileOverride` pair.
 *
 * - An explicit `@profileId` suffix on `modelOverride` always wins.
 * - Otherwise, when `sessions.patch` (subagents, `/model`, UI pin) strips
 *   `@<viaProfileId>` out of `modelOverride` into `authProfileOverride` (with
 *   source `"user"` or unset — never `"auto"` placer state), preserve that
 *   `:via:` profile as a hard payer-affinity pin so cooldown/hold never escapes
 *   to a direct pay-per-use key or a different router connection.
 */
export function resolveStoredSessionPinProfileId(params: {
  modelOverride?: string;
  authProfileOverride?: string;
  authProfileOverrideSource?: "auto" | "user";
  store?: AuthProfileStore | null;
}): string | undefined {
  const fromModel = params.modelOverride?.trim() ? parsePinnedModelOverride(params.modelOverride).profileId : undefined;
  if (fromModel) {
    return fromModel;
  }
  const authProfile = params.authProfileOverride?.trim();
  if (!authProfile || params.authProfileOverrideSource === "auto") {
    return undefined;
  }
  // The credential decides (T-1206): a direct sign-in stored under a `:via:` id is a direct account,
  // and a user pin on it is an ordinary pin. The id shape is the answer only with no store to read.
  const cred = params.store?.profiles?.[authProfile];
  if (cred) {
    return isVirtualAccountCredential(cred) ? authProfile : undefined;
  }
  return isVirtualAccountProfileId(authProfile) ? authProfile : undefined;
}

/**
 * Canonical router-connection group key for merging consecutive same-model
 * pinned sibling entries in a fallback chain.
 *
 * Returns a group key ONLY for `:via:` virtual accounts (scoped to
 * `via.connectionProfileId` when present in `store`, falling back to adapter id
 * from `<provider>:via:<adapter>:<prefix>`). Returns `undefined` for direct
 * accounts so two distinct direct profiles or cross-router profiles never merge.
 */
export function payerAffinityGroupKey(profileId: string, store?: AuthProfileStore | null): string | undefined {
  const trimmed = profileId.trim();
  if (!trimmed) {
    return undefined;
  }
  const cred = store?.profiles?.[trimmed];
  if (cred) {
    if (!isVirtualAccountCredential(cred)) {
      return undefined;
    }
    return `via:${cred.via.connectionProfileId}`;
  }
  const parsed = parseVirtualAccountProfileId(trimmed);
  if (!parsed) {
    return undefined;
  }
  return `via-adapter:${parsed.adapter}`;
}
