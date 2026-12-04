/**
 * Payer-affinity helpers for `@profileId`-pinned model refs and migrated router choices.
 *
 * When a saved choice or session pin carries `@<viaProfileId>` from a router connection,
 * resolution and failover may rotate among sibling `:via:` accounts of that SAME router
 * connection serving the same upstream provider and model, but MUST NEVER widen onto a
 * same-upstream direct account or a different router connection.
 */

import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import type { EffortLevel } from "../../catalog/curated-models.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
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
export function resolvePayerAffinityProfiles(params: {
  store: AuthProfileStore | null | undefined;
  profileId: string;
  provider: string;
  modelId?: string;
  includeSameConnectionSiblings?: boolean;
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
  const out: string[] = [pinned];
  const seen = new Set<string>([pinned]);
  for (const [id, candidate] of Object.entries(params.store.profiles)) {
    if (seen.has(id) || !isVirtualAccountCredential(candidate)) {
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
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Expand and deduplicate a list of pinned profile IDs while preserving order and
 * strictly bounding any sibling expansion to each virtual account's own router connection.
 */
export function resolvePayerAffinityProfilesForSet(params: {
  store: AuthProfileStore | null | undefined;
  profileIds: readonly string[];
  provider: string;
  modelId?: string;
  includeSameConnectionSiblings?: boolean;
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
