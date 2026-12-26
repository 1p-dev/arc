/**
 * Saved-choice migration helpers for virtual-account cutover and boot-time replay.
 *
 * When a router connection's shared unpinned profile (`cliproxy:default`) is turned off for
 * automatic routing (`not_routable`, D-1203 §6), every saved model choice naming that router
 * (`cliproxy/<model>[thinking][@profile]` or `cliproxy/<prefix>/<model>`) moves onto the
 * real upstream models served by that router's synced virtual accounts while strictly
 * preserving payer affinity:
 * - Only synced virtual accounts belonging to the source router connection are considered
 *   (never direct accounts, never other router connections, never altering billing/routability).
 * - Targets are emitted as payer-pinned `upstream/model@<viaProfileId>` entries in Default Pool
 *   order (routable synced via-accounts ahead of held ones), so dispatch and failover never widen
 *   onto a same-upstream direct account (including an approved pay-per-use API key) or another router.
 * - Explicit parent-connection pins (e.g. `@cliproxy:default`) expand strictly to that connection's
 *   synced `:via:` `@profileId` entries — never dropped to a bare `upstream/model` ref.
 * - Bare-only slots (`routing_kind_order`, `routing_model_switches`, `kindSeed:*`, `tools.media`
 *   `{ provider, model }`, `agents.defaults.models` map keys) only rewrite when the target upstream
 *   provider has zero direct or other-router accounts in `store.profiles`; otherwise they stay
 *   untouched so payers are never widened.
 * - On already-rewritten v1 installs (`virtualAccountSavedChoicesV1` version 1), `migrated_model_refs`
 *   is upgraded to `@<viaProfileId>` and bare v1 targets are tightened ONLY when every non-machine
 *   account of that upstream provider belongs to the source router connection (never touching
 *   pre-existing direct routes such as `smart-fold` `anthropic/claude-haiku-5-5`).
 */

import fs from "node:fs/promises";
import { chainEntryDedupeKey, formatChainEntry, splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { resolvePlayerOneConfigPath } from "../../canon/paths.js";
import { composeAgentsIntoConfig, mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { rewriteAgentHarnessModels, type AgentHarnessRow } from "../agent-harness/store.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import type { RoutingReferenceRewrite } from "../routing/store.js";
import { isManagedInfrastructureCredential } from "./credential-state.js";
import { readAccountPlace } from "./routability.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

const log = createSubsystemLogger("virtual-account-migration");

const SKIPPED_CONFIG_PATHS = new Set(["models.providers", "auth", "plugins"]);

type PlainRecord = Record<string, unknown>;

export type MigratedModelRefPlan = {
  /** Deterministic 1:1 payer-pinned target per legacy ref (for `migrated_model_refs` & single-ref slots). */
  singleRefs: Record<string, string>;
  /** Ordered 1:N payer-pinned targets per legacy ref (for chains: default, rules, lists, fallbacks, pool auto). */
  chainRefs: Record<string, string[]>;
  /** Exact unambiguous 1:1 subset (single target only). */
  unambiguousRefs: Record<string, string>;
  /** Lowercased lookup maps for O(1) case-insensitive rewrites. */
  singleRefsLower: ReadonlyMap<string, string>;
  chainRefsLower: ReadonlyMap<string, readonly string[]>;
  /** For an entry pinned to one account, when more routers' accounts may answer it than move here; else `chainRefsLower`. */
  accountChainRefsLower?: ReadonlyMap<string, readonly string[]>;
  /** Per-connection lookup keyed by `${connIdLower}\0${oldRefLower}` for explicit parent pins (`@cliproxy:default`). */
  connectionSingleRefsLower: ReadonlyMap<string, string>;
  connectionChainRefsLower: ReadonlyMap<string, readonly string[]>;
  /** Bare `upstream/model` targets proven safe for bare-only slots (zero direct or other-router accounts on upstream). */
  bareSafeSingleRefsLower: ReadonlyMap<string, string>;
  /** Bare-to-pinned tightening maps for v1-already-rewritten installs (strictly router-exclusive upstreams only). */
  v1BareTightenSingleRefsLower: ReadonlyMap<string, string>;
  v1BareTightenChainRefsLower: ReadonlyMap<string, readonly string[]>;
};

type CandidateTarget = {
  target: string;
  bareTarget: string;
  upstream: string;
  connectionProfileId: string;
  routable: boolean;
  poolRank: number;
};

function isRecord(value: unknown): value is PlainRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function providerOfProfileId(profileId: string): string | undefined {
  const colon = profileId.indexOf(":");
  if (colon <= 0) {
    return undefined;
  }
  const raw = profileId.slice(0, colon).trim();
  return raw ? normalizeProviderIdForAuth(raw) : undefined;
}

export function providerOfModelRef(ref: string): string | undefined {
  const { model } = splitTrailingAuthProfile(ref);
  const slash = model.indexOf("/");
  if (slash <= 0) {
    return undefined;
  }
  const raw = model.slice(0, slash).trim();
  return raw ? normalizeProviderIdForAuth(raw) : undefined;
}

function parseProviderAndModel(ref: string): { provider: string; model: string } | undefined {
  const trimmed = ref.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) {
    return undefined;
  }
  const provider = trimmed.slice(0, slash).trim();
  const model = trimmed.slice(slash + 1).trim();
  return provider && model ? { provider, model } : undefined;
}

export function isVirtualAccountRoutableForChat(store: AuthProfileStore, profileId: string, now: number): boolean {
  if (readAccountPlace(store, profileId, "chat") === "not_routable") {
    return false;
  }
  if (store.arcUse?.[profileId]?.allowed === false) {
    return false;
  }
  const opDisable = store.operatorDisabled?.[profileId];
  if (opDisable && (opDisable.until == null || opDisable.until > now)) {
    return false;
  }
  // Transient cooldowns (`usageStats.cooldownUntil` / `disabledUntil`, router `nextRetryAt`)
  // belong to runtime failover, not to saved routing order (router-accounts/plan.md, D-1201).
  // Only durable non-routable states demote a virtual account in saved-choice plans.
  const cred = store.profiles?.[profileId];
  if (cred && isVirtualAccountCredential(cred)) {
    const status = cred.display?.status;
    if (status === "sign_in_failed" || status === "disabled_upstream" || status === "not_serving") {
      return false;
    }
    if (!Array.isArray(cred.servedModels) || cred.servedModels.length === 0) {
      return false;
    }
  }
  return true;
}

/**
 * True when EVERY non-machine, non-infrastructure account for `upstream` in `store.profiles`
 * is a virtual account belonging to `connectionProfileId` (zero direct accounts and zero
 * other-router accounts). Only then is a bare `upstream/model` ref guaranteed not to widen
 * onto another payer or collide with a pre-existing direct route.
 */
function isUpstreamExclusiveToConnection(
  store: AuthProfileStore,
  upstream: string,
  connectionProfileId: string,
): boolean {
  const normalizedUpstream = normalizeProviderIdForAuth(upstream);
  if (!normalizedUpstream) {
    return false;
  }
  let matchedVirtual = false;
  for (const cred of Object.values(store.profiles ?? {})) {
    if (!cred || cred.type === "machine" || isManagedInfrastructureCredential(cred)) {
      continue;
    }
    if (normalizeProviderIdForAuth(cred.provider) !== normalizedUpstream) {
      continue;
    }
    if (!isVirtualAccountCredential(cred) || cred.via.connectionProfileId !== connectionProfileId) {
      return false;
    }
    matchedVirtual = true;
  }
  return matchedVirtual;
}

function sortCandidateTargets(targets: Iterable<CandidateTarget>): CandidateTarget[] {
  return [...targets].toSorted((a, b) => {
    if (a.routable !== b.routable) {
      return a.routable ? -1 : 1;
    }
    return a.poolRank - b.poolRank;
  });
}

/**
 * Build the complete payer-affinity saved-choice redirect plan from synced virtual accounts
 * in `store`, ordered by `defaultPoolAccountOrder`, merged with any persisted `existingModelRefs`.
 *
 * Triggered strictly by migration state (presence of synced `:via:` virtual accounts or
 * persisted `migrated_model_refs`), never by whether the parent connection (`cliproxy:default`)
 * is currently `routable` or `not_routable`. Direct accounts are never added and billing /
 * account-place switches are never altered.
 */
export function buildMigratedModelRefPlan(params: {
  store: AuthProfileStore;
  defaultPoolAccountOrder?: readonly string[];
  /**
   * When set (installs with account pools), restrict candidate targets to virtual accounts
   * that belong to at least one pool so unplaced router copies (T-1215) never become targets
   * in `migrated_model_refs`.
   */
  pooledProfileIds?: ReadonlySet<string>;
  /** Only these router connections' accounts are targets; none when it is empty, every router's when it is absent. */
  connectionProfileIds?: readonly string[];
  existingModelRefs?: ReadonlyMap<string, string>;
  /**
   * When true (v1 -> v2 upgrade replay), build safe tightening maps for bare `upstream/model`
   * refs previously written by v1, strictly limited to upstreams owned exclusively by the
   * source router connection (zero direct or other-router accounts on that upstream).
   */
  tightenBareV1Refs?: boolean;
  /** Evaluation timestamp in ms (defaults to `Date.now()`). */
  now?: number;
}): MigratedModelRefPlan {
  const { store } = params;
  const now = params.now ?? Date.now();
  const profiles = store.profiles ?? {};
  const poolRankByProfile = new Map<string, number>();
  (params.defaultPoolAccountOrder ?? []).forEach((id, index) => {
    const trimmed = id.trim();
    if (trimmed && !poolRankByProfile.has(trimmed)) {
      poolRankByProfile.set(trimmed, index);
    }
  });
  const filterConnections =
    params.connectionProfileIds && new Set(params.connectionProfileIds.map((id) => id.trim()).filter(Boolean));

  const virtuals: Array<{
    profileId: string;
    credential: VirtualAccountCredential;
    connectionProfileId: string;
    connectionProvider: string;
    poolRank: number;
    routable: boolean;
  }> = [];

  let fallbackRank = poolRankByProfile.size + 1;
  for (const [profileId, credential] of Object.entries(profiles)) {
    if (!isVirtualAccountCredential(credential) || credential.servedModels.length === 0) {
      continue;
    }
    if (params.pooledProfileIds && !params.pooledProfileIds.has(profileId)) {
      continue;
    }
    const connId = credential.via.connectionProfileId;
    if (filterConnections && !filterConnections.has(connId)) {
      continue;
    }
    const connCred = profiles[connId];
    const connProvider = normalizeProviderIdForAuth(
      connCred?.provider ?? providerOfProfileId(connId) ?? credential.via.adapter,
    );
    const upstream = normalizeProviderIdForAuth(credential.provider);
    if (!connProvider || !upstream || upstream === connProvider || upstream === "cliproxy") {
      continue;
    }
    const poolRank = poolRankByProfile.get(profileId) ?? fallbackRank++;
    virtuals.push({
      profileId,
      credential,
      connectionProfileId: connId,
      connectionProvider: connProvider,
      poolRank,
      routable: isVirtualAccountRoutableForChat(store, profileId, now),
    });
  }

  const orderedVirtuals = virtuals.toSorted((a, b) => a.poolRank - b.poolRank);

  const buckets = new Map<string, { displayOld: string; targets: Map<string, CandidateTarget> }>();
  const connBuckets = new Map<string, { displayOld: string; connId: string; targets: Map<string, CandidateTarget> }>();

  const recordInBucket = (
    map: Map<string, { displayOld: string; targets: Map<string, CandidateTarget> }>,
    key: string,
    displayOld: string,
    candidate: CandidateTarget,
  ): void => {
    let bucket = map.get(key);
    if (!bucket) {
      bucket = { displayOld, targets: new Map() };
      map.set(key, bucket);
    }
    const targetKey = candidate.target.toLowerCase();
    const existing = bucket.targets.get(targetKey);
    if (!existing) {
      bucket.targets.set(targetKey, { ...candidate });
    } else {
      existing.routable = existing.routable || candidate.routable;
      if (candidate.poolRank < existing.poolRank) {
        existing.poolRank = candidate.poolRank;
      }
    }
  };

  const addCandidate = (oldRef: string, candidate: CandidateTarget): void => {
    if (!oldRef || !candidate.target || oldRef.toLowerCase() === candidate.target.toLowerCase()) {
      return;
    }
    const oldKey = oldRef.toLowerCase();
    recordInBucket(buckets, oldKey, oldRef, candidate);

    const connKey = `${candidate.connectionProfileId.toLowerCase()}\u0000${oldKey}`;
    let cBucket = connBuckets.get(connKey);
    if (!cBucket) {
      cBucket = { displayOld: oldRef, connId: candidate.connectionProfileId, targets: new Map() };
      connBuckets.set(connKey, cBucket);
    }
    const targetKey = candidate.target.toLowerCase();
    const existing = cBucket.targets.get(targetKey);
    if (!existing) {
      cBucket.targets.set(targetKey, { ...candidate });
    } else {
      existing.routable = existing.routable || candidate.routable;
      if (candidate.poolRank < existing.poolRank) {
        existing.poolRank = candidate.poolRank;
      }
    }
  };

  for (const item of orderedVirtuals) {
    const upstream = normalizeProviderIdForAuth(item.credential.provider);
    const prefix = item.credential.via.prefix.trim();
    for (const rawCanonical of item.credential.servedModels) {
      const canonical = rawCanonical.trim();
      if (!canonical) {
        continue;
      }
      const bareTarget = `${upstream}/${canonical}`;
      const candidate: CandidateTarget = {
        target: `${bareTarget}@${item.profileId}`,
        bareTarget,
        upstream,
        connectionProfileId: item.connectionProfileId,
        routable: item.routable,
        poolRank: item.poolRank,
      };
      addCandidate(`${item.connectionProvider}/${canonical}`, candidate);
      if (prefix) {
        addCandidate(`${item.connectionProvider}/${prefix}/${canonical}`, candidate);
      }
      const wire = item.credential.wireModelIds?.[canonical]?.trim();
      if (wire && wire !== canonical) {
        addCandidate(`${item.connectionProvider}/${wire}`, candidate);
        if (prefix) {
          addCandidate(`${item.connectionProvider}/${prefix}/${wire}`, candidate);
        }
      }
    }
  }

  const singleRefs: Record<string, string> = {};
  const chainRefs: Record<string, string[]> = {};
  const unambiguousRefs: Record<string, string> = {};
  const singleRefsLower = new Map<string, string>();
  const chainRefsLower = new Map<string, readonly string[]>();
  const connectionSingleRefsLower = new Map<string, string>();
  const connectionChainRefsLower = new Map<string, readonly string[]>();
  const bareSafeSingleRefsLower = new Map<string, string>();
  const v1BareTightenSingleRefsLower = new Map<string, string>();
  const v1BareTightenChainRefsLower = new Map<string, readonly string[]>();

  const exclusivityCache = new Map<string, boolean>();
  const isExclusive = (upstream: string, connId: string): boolean => {
    const key = `${upstream}\u0000${connId}`;
    let cached = exclusivityCache.get(key);
    if (cached === undefined) {
      cached = isUpstreamExclusiveToConnection(store, upstream, connId);
      exclusivityCache.set(key, cached);
    }
    return cached;
  };

  for (const [oldKey, { displayOld, targets }] of buckets) {
    const orderedCandidates = sortCandidateTargets(targets.values());
    const ordered = orderedCandidates.map((entry) => entry.target);
    const first = orderedCandidates[0];
    if (!first) {
      continue;
    }
    singleRefs[displayOld] = first.target;
    chainRefs[displayOld] = ordered;
    singleRefsLower.set(oldKey, first.target);
    chainRefsLower.set(oldKey, ordered);
    if (ordered.length === 1) {
      unambiguousRefs[displayOld] = first.target;
    }
    if (isExclusive(first.upstream, first.connectionProfileId)) {
      bareSafeSingleRefsLower.set(oldKey, first.bareTarget);
    }
  }

  for (const [connKey, { displayOld, connId, targets }] of connBuckets) {
    const orderedCandidates = sortCandidateTargets(targets.values());
    const ordered = orderedCandidates.map((entry) => entry.target);
    const first = orderedCandidates[0];
    if (!first) {
      continue;
    }
    connectionSingleRefsLower.set(connKey, first.target);
    connectionChainRefsLower.set(connKey, ordered);
    // Also record explicit `oldRef@connectionProfileId` in `singleRefs` so `migrated_model_refs`
    // supports O(1) connection-scoped lazy session redirects for parent-pinned sessions.
    const parentPinnedKey = `${displayOld}@${connId}`;
    if (!singleRefsLower.has(parentPinnedKey.toLowerCase())) {
      singleRefs[parentPinnedKey] = first.target;
      singleRefsLower.set(parentPinnedKey.toLowerCase(), first.target);
    }
  }

  // Inherit persisted `existingModelRefs` that are NOT superseded by live synced `:via:` targets,
  // only when they already carry a `@profileId` pin (never propagating stale bare refs that could
  // widen onto a direct account). When `tightenBareV1Refs` is enabled, also build safe bare->pinned
  // tightening entries strictly for router-exclusive upstreams.
  for (const [rawOld, rawNew] of params.existingModelRefs ?? []) {
    const oldRef = rawOld.trim();
    const newRef = rawNew.trim();
    if (!oldRef || !newRef || oldRef.toLowerCase() === newRef.toLowerCase()) {
      continue;
    }
    const oldKey = oldRef.toLowerCase();
    const newSplit = splitTrailingAuthProfile(newRef);

    if (params.tightenBareV1Refs && !newSplit.profile) {
      const bareKey = newSplit.model.trim().toLowerCase();
      const upgradedTargets = chainRefsLower.get(oldKey);
      const bucket = buckets.get(oldKey);
      if (upgradedTargets && upgradedTargets.length > 0 && bucket) {
        const matchingCandidates = sortCandidateTargets(bucket.targets.values()).filter(
          (candidate) => candidate.bareTarget.toLowerCase() === bareKey,
        );
        const firstMatch = matchingCandidates[0];
        if (
          firstMatch &&
          matchingCandidates.every((c) => c.connectionProfileId === firstMatch.connectionProfileId) &&
          isExclusive(firstMatch.upstream, firstMatch.connectionProfileId) &&
          !v1BareTightenChainRefsLower.has(bareKey)
        ) {
          const tightenedTargets = matchingCandidates.map((c) => c.target);
          v1BareTightenSingleRefsLower.set(bareKey, tightenedTargets[0]);
          v1BareTightenChainRefsLower.set(bareKey, tightenedTargets);
        }
      }
    }

    if (singleRefsLower.has(oldKey)) {
      continue;
    }
    if (!newSplit.profile) {
      continue;
    }
    singleRefs[oldRef] = newRef;
    chainRefs[oldRef] = [newRef];
    unambiguousRefs[oldRef] = newRef;
    singleRefsLower.set(oldKey, newRef);
    chainRefsLower.set(oldKey, [newRef]);
  }

  return {
    singleRefs,
    chainRefs,
    unambiguousRefs,
    singleRefsLower,
    chainRefsLower,
    connectionSingleRefsLower,
    connectionChainRefsLower,
    bareSafeSingleRefsLower,
    v1BareTightenSingleRefsLower,
    v1BareTightenChainRefsLower,
  };
}

/** The stored redirects whose old ref names a provider `keep` accepts: a router's plan takes in no other router's. */
export function modelRefsOfProviders(
  refs: ReadonlyMap<string, string>,
  keep: (provider: string) => boolean,
): Map<string, string> {
  return new Map([...refs].filter(([oldRef]) => keep(providerOfModelRef(oldRef) ?? "")));
}

/** The old account ids of these routers' accounts, with their new ones: a router's rewrite takes in no other router's. */
export function profileRefsOfRouters(
  refs: ReadonlyMap<string, string>,
  store: AuthProfileStore,
  connectionProfileIds: readonly string[],
): Map<string, string> {
  const providers = new Set(
    connectionProfileIds.map(
      (id) => normalizeProviderIdForAuth(store.profiles[id]?.provider ?? "") || providerOfProfileId(id),
    ),
  );
  return new Map(
    [...refs].filter(([oldId, newId]) => {
      const account = store.profiles[newId];
      return isVirtualAccountCredential(account)
        ? connectionProfileIds.includes(account.via.connectionProfileId)
        : providers.has(providerOfProfileId(oldId) ?? "");
    }),
  );
}

/** True when `plan` has an account of this router connection to move its saved choices to. */
export function planHasAccountsOf(plan: MigratedModelRefPlan, connectionProfileId: string): boolean {
  const prefix = `${connectionProfileId.toLowerCase()}\u0000`;
  for (const key of plan.connectionChainRefsLower.keys()) {
    if (key.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function normalizeEntryDedupKey(entry: string): string {
  return chainEntryDedupeKey(entry);
}

/**
 * Rewrite one saved model entry (`provider/model[@profile][thinking,harness]`), preserving its
 * trailing thinking level, harness preference, and payer affinity (`@<viaProfileId>`).
 *
 * Returns undefined when the entry is untouched (including malformed thinking levels/harnesses,
 * unserved router models, unmapped parent pins, or bare-only slots whose upstream is not
 * exclusive to the source router connection).
 */
export function rewriteMigratedModelEntry(
  entry: string,
  plan: MigratedModelRefPlan,
  profileMap: ReadonlyMap<string, string>,
  opts?: { expandChain?: boolean; bareOnly?: boolean },
): string[] | undefined {
  const { ref, thinking, harness, invalidThinking, invalidHarness } = splitTrailingThinkingLevel(entry);
  if (invalidThinking !== undefined || invalidHarness !== undefined) {
    return undefined;
  }
  const trimmedRef = ref.trim();
  if (!trimmedRef) {
    return undefined;
  }

  const { model, profile } = splitTrailingAuthProfile(trimmedRef);
  const bareModel = model.trim();
  if (!bareModel) {
    return undefined;
  }

  const bareKey = bareModel.toLowerCase();
  const oldModelProvider = providerOfModelRef(bareModel);

  // Bare-only slots (e.g. `routing_kind_order`, `kindSeed:*`, `{ provider, model }`,
  // `agents.defaults.models` map keys) cannot carry `@profileId`. Only rewrite them when
  // the target upstream is exclusively owned by the source router connection.
  if (opts?.bareOnly) {
    if (profile) {
      return undefined;
    }
    const bareSafe = plan.bareSafeSingleRefsLower.get(bareKey);
    if (!bareSafe) {
      return undefined;
    }
    const formatted = formatChainEntry(bareSafe, thinking, harness ?? null);
    return formatted === entry ? undefined : [formatted];
  }

  const remappedProfile = profile ? profileMap.get(profile) : undefined;
  const allTargets = plan.chainRefsLower.get(bareKey);

  // Case 1: Explicit migrated child `@profile` (e.g. `@cliproxy:a1` -> `@anthropic:via:cliproxy:a1`).
  if (profile && remappedProfile) {
    const remappedLower = remappedProfile.toLowerCase();
    const remappedProfileProvider = providerOfProfileId(remappedProfile);
    let targetEntries: string[] | undefined;
    const accountTargets = (plan.accountChainRefsLower ?? plan.chainRefsLower).get(bareKey);
    if (accountTargets && accountTargets.length > 0) {
      const exactProfileMatches = accountTargets.filter(
        (candidate) => splitTrailingAuthProfile(candidate).profile?.toLowerCase() === remappedLower,
      );
      if (exactProfileMatches.length > 0) {
        targetEntries = opts?.expandChain ? [...exactProfileMatches] : [exactProfileMatches[0]];
      } else if (remappedProfileProvider) {
        const narrowed = accountTargets
          .filter((candidate) => providerOfModelRef(candidate) === remappedProfileProvider)
          .map((candidate) => `${splitTrailingAuthProfile(candidate).model}@${remappedProfile}`);
        if (narrowed.length > 0) {
          targetEntries = opts?.expandChain ? narrowed : [narrowed[0]];
        }
      }
    }
    if (!targetEntries) {
      if (remappedProfile === profile) {
        return undefined;
      }
      targetEntries = [`${bareModel}@${remappedProfile}`];
    }
    const formatted = targetEntries.map((item) => formatChainEntry(item, thinking, harness ?? null));
    return formatted.length === 1 && formatted[0] === entry ? undefined : formatted;
  }

  // Case 2: Explicit unmapped parent-connection `@profile` (e.g. `@cliproxy:default`).
  // Expand strictly to THAT connection's synced `:via:` `@profileId` entries — never drop to bare.
  if (profile && !remappedProfile && oldModelProvider && providerOfProfileId(profile) === oldModelProvider) {
    const connKey = `${profile.toLowerCase()}\u0000${bareKey}`;
    const connTargets = opts?.expandChain
      ? plan.connectionChainRefsLower.get(connKey)
      : (() => {
          const single = plan.connectionSingleRefsLower.get(connKey);
          return single ? [single] : undefined;
        })();
    if (!connTargets || connTargets.length === 0) {
      return undefined;
    }
    const formatted = connTargets.map((item) => formatChainEntry(item, thinking, harness ?? null));
    return formatted.length === 1 && formatted[0] === entry ? undefined : formatted;
  }

  // Case 3: Unpinned router model ref (no `@profile`), or unrelated explicit `@profile`.
  let targetEntries: readonly string[] | undefined;
  if (opts?.expandChain) {
    targetEntries = allTargets;
  } else {
    const single = plan.singleRefsLower.get(bareKey);
    targetEntries = single ? [single] : undefined;
  }

  if (targetEntries && targetEntries.length > 0) {
    // If an unrelated explicit `@profile` was carried (not belonging to the router provider),
    // never widen or drop it — only rewrite when no conflicting profile is present.
    if (profile) {
      return undefined;
    }
    const formatted = targetEntries.map((item) => formatChainEntry(item, thinking, harness ?? null));
    return formatted.length === 1 && formatted[0] === entry ? undefined : formatted;
  }

  // Case 4: Already-rewritten v1 bare ref on a router-exclusive upstream -> tighten to `@<viaProfileId>`.
  if (!profile) {
    const tightened = opts?.expandChain
      ? plan.v1BareTightenChainRefsLower.get(bareKey)
      : (() => {
          const single = plan.v1BareTightenSingleRefsLower.get(bareKey);
          return single ? [single] : undefined;
        })();
    if (tightened && tightened.length > 0) {
      const formatted = tightened.map((item) => formatChainEntry(item, thinking, harness ?? null));
      return formatted.length === 1 && formatted[0] === entry ? undefined : formatted;
    }
  }

  return undefined;
}

/**
 * Rewrite an ordered model chain, expanding router refs into payer-pinned `@<viaProfileId>`
 * entries in Default Pool order while preserving `[thinking]` and deduplicating (earlier entry wins).
 */
export function rewriteMigratedModelChain(
  models: readonly string[],
  plan: MigratedModelRefPlan,
  profileMap: ReadonlyMap<string, string>,
): string[] | undefined {
  if (plan.chainRefsLower.size === 0 && plan.v1BareTightenChainRefsLower.size === 0 && profileMap.size === 0) {
    return undefined;
  }
  let changed = false;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of models) {
    const moved = rewriteMigratedModelEntry(entry, plan, profileMap, { expandChain: true });
    const items = moved ?? [entry];
    if (moved !== undefined) {
      changed = true;
    }
    for (const item of items) {
      const key = normalizeEntryDedupKey(item);
      if (seen.has(key)) {
        changed = true;
        continue;
      }
      seen.add(key);
      out.push(item);
    }
  }
  return changed ? out : undefined;
}

/** Rewrite a `|`-joined `kindSeed:*` value (bare-only), or return undefined when unchanged. */
export function rewriteMigratedKindSeed(
  value: unknown,
  plan: MigratedModelRefPlan,
  profileMap: ReadonlyMap<string, string>,
): string | undefined {
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  let changed = false;
  const parts = value.split("|").map((part) => {
    const moved = rewriteMigratedModelEntry(part, plan, profileMap, { expandChain: false, bareOnly: true });
    if (!moved || moved.length === 0 || moved[0] === part) {
      return part;
    }
    changed = true;
    return moved[0];
  });
  return changed ? parts.join("|") : undefined;
}

/** Build the `RoutingReferenceRewrite` used by `retargetRoutingReferences` during migration & replay. */
export function buildSavedChoicesRoutingRewrite(params: {
  profileMap: ReadonlyMap<string, string>;
  plan: MigratedModelRefPlan;
  rewriteHarnessPool: (value: unknown) => unknown;
}): RoutingReferenceRewrite {
  const { profileMap, plan, rewriteHarnessPool } = params;
  return {
    chain: (models) => rewriteMigratedModelChain(models, plan, profileMap),
    providerOrder: () => undefined,
    harnessPool: rewriteHarnessPool,
    rowKey: (key) => {
      const moved = rewriteMigratedModelEntry(key, plan, profileMap, { expandChain: false, bareOnly: true });
      return moved && moved[0] !== key ? moved[0] : undefined;
    },
    kindSeed: (value) => rewriteMigratedKindSeed(value, plan, profileMap),
  };
}

// ── 1p.json / agent.json pure config walker & atomic writer ─────────────────

function rewritePrimaryAndFallbacksObject(
  node: PlainRecord,
  plan: MigratedModelRefPlan,
  profileMap: ReadonlyMap<string, string>,
): boolean {
  let changed = false;
  let extraFallbacks: string[] = [];

  if (typeof node.primary === "string") {
    const expanded = rewriteMigratedModelEntry(node.primary, plan, profileMap, { expandChain: true });
    if (expanded && expanded.length > 0) {
      if (expanded[0] !== node.primary) {
        node.primary = expanded[0];
        changed = true;
      }
      if (expanded.length > 1) {
        extraFallbacks = expanded.slice(1);
      }
    }
  }

  const existingFallbacks = Array.isArray(node.fallbacks)
    ? node.fallbacks.filter((v): v is string => typeof v === "string")
    : undefined;
  if (extraFallbacks.length > 0 || existingFallbacks !== undefined) {
    const primaryKey = typeof node.primary === "string" ? normalizeEntryDedupKey(node.primary) : undefined;
    const rawCombined = [...extraFallbacks, ...(existingFallbacks ?? [])];
    const rewritten = rewriteMigratedModelChain(rawCombined, plan, profileMap) ?? rawCombined;
    const deduped: string[] = [];
    const seen = new Set<string>(primaryKey ? [primaryKey] : []);
    for (const entry of rewritten) {
      const key = normalizeEntryDedupKey(entry);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      deduped.push(entry);
    }
    const prev = existingFallbacks ?? [];
    if (deduped.length !== prev.length || deduped.some((entry, idx) => entry !== prev[idx])) {
      node.fallbacks = deduped;
      changed = true;
    }
  }

  return changed;
}

function rewriteModelMapKeys(
  map: PlainRecord,
  plan: MigratedModelRefPlan,
  profileMap: ReadonlyMap<string, string>,
): boolean {
  let changed = false;
  for (const key of Object.keys(map)) {
    const targets = rewriteMigratedModelEntry(key, plan, profileMap, { expandChain: false, bareOnly: true });
    if (!targets || targets.length === 0 || (targets.length === 1 && targets[0] === key)) {
      continue;
    }
    const value = map[key];
    delete map[key];
    for (const nextKey of targets) {
      const existing = map[nextKey];
      map[nextKey] = isRecord(existing) && isRecord(value) ? { ...value, ...existing } : (existing ?? value);
    }
    changed = true;
  }
  return changed;
}

function walkConfigNode(
  node: PlainRecord | unknown[],
  path: string,
  plan: MigratedModelRefPlan,
  profileMap: ReadonlyMap<string, string>,
): boolean {
  let changed = false;
  if (Array.isArray(node)) {
    if (node.length > 0 && node.every((v) => typeof v === "string")) {
      const moved = rewriteMigratedModelChain(node, plan, profileMap);
      if (moved) {
        node.splice(0, node.length, ...moved);
        return true;
      }
      return false;
    }
    for (let i = 0; i < node.length; i += 1) {
      const item = node[i];
      if (isRecord(item) || Array.isArray(item)) {
        if (walkConfigNode(item, `${path}[${i}]`, plan, profileMap)) {
          changed = true;
        }
      }
    }
    return changed;
  }

  // Handle `{ provider, model }` pairs (e.g. `tools.media.*.models[]`, bare-only).
  if (
    typeof node.provider === "string" &&
    typeof node.model === "string" &&
    node.provider.trim() &&
    node.model.trim() &&
    providerOfModelRef(node.model.trim()) !== normalizeProviderIdForAuth(node.provider)
  ) {
    const combined = `${node.provider.trim()}/${node.model.trim()}`;
    const moved = rewriteMigratedModelEntry(combined, plan, profileMap, { expandChain: false, bareOnly: true });
    if (moved && moved[0]) {
      const parsed = parseProviderAndModel(moved[0]);
      if (parsed && (parsed.provider !== node.provider || parsed.model !== node.model)) {
        node.provider = parsed.provider;
        node.model = parsed.model;
        changed = true;
      }
    }
  }

  // Handle `{ primary, fallbacks }` model-choice objects (default and per-agent model lists).
  const handledPrimaryFallbacks =
    typeof node.primary === "string" || (Array.isArray(node.fallbacks) && node.fallbacks.length > 0);
  if (handledPrimaryFallbacks) {
    if (rewritePrimaryAndFallbacksObject(node, plan, profileMap)) {
      changed = true;
    }
  }

  for (const key of Object.keys(node)) {
    const childPath = path ? `${path}.${key}` : key;
    if (SKIPPED_CONFIG_PATHS.has(childPath)) {
      continue;
    }
    if (handledPrimaryFallbacks && (key === "primary" || key === "fallbacks")) {
      continue;
    }
    const value = node[key];
    if (typeof value === "string") {
      const moved = rewriteMigratedModelEntry(value, plan, profileMap, { expandChain: false });
      if (moved && moved[0] && moved[0] !== value) {
        node[key] = moved[0];
        changed = true;
      }
      continue;
    }
    if (key === "models" && isRecord(value)) {
      if (rewriteModelMapKeys(value, plan, profileMap)) {
        changed = true;
      }
    }
    if (isRecord(value) || Array.isArray(value)) {
      if (walkConfigNode(value, childPath, plan, profileMap)) {
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * Pure transform for saved router model choices across `1p.json` (with `agents.list` composed in).
 * Leaves `models.providers`, `auth`, `plugins`, direct refs, and unmapped refs untouched.
 */
export function rewriteConfigSavedChoices(
  config: PlainRecord,
  plan: MigratedModelRefPlan,
  profileMap: ReadonlyMap<string, string>,
): { next: PlainRecord; changed: boolean } {
  if (plan.chainRefsLower.size === 0 && plan.v1BareTightenChainRefsLower.size === 0 && profileMap.size === 0) {
    return { next: config, changed: false };
  }
  const next = structuredClone(config);
  const changed = walkConfigNode(next, "", plan, profileMap);
  return { next: changed ? next : config, changed };
}

/** Under vitest with no isolated config or state dir, the global stores are the developer's own: leave them alone. */
export function shouldSkipGlobalStoresInVitest(): boolean {
  if (!process.env.VITEST) {
    return false;
  }
  return !process.env.PLAYER_ONE_CONFIG_PATH?.trim() && !process.env.PLAYER_ONE_STATE_DIR?.trim();
}

/** `1p.json` with the file-backed agents composed in, read without the lock. Throws when it is missing or unreadable. */
export async function readConfigWithAgents(): Promise<PlainRecord> {
  return composeAgentsIntoConfig(JSON.parse(await fs.readFile(resolvePlayerOneConfigPath(), "utf-8")) as PlainRecord);
}

/**
 * Atomically rewrite saved router model choices in `1p.json` + file-backed `agent.json` files
 * through `mutateConfigFile` (locked, backup-safe, zero writes when nothing changed).
 */
export async function applySavedChoicesConfigRewrite(
  plan: MigratedModelRefPlan,
  profileMap: ReadonlyMap<string, string>,
  opts?: { mutateConfig?: typeof mutateConfigFile },
): Promise<boolean> {
  if (plan.chainRefsLower.size === 0 && plan.v1BareTightenChainRefsLower.size === 0 && profileMap.size === 0) {
    return true;
  }
  if (!opts?.mutateConfig && shouldSkipGlobalStoresInVitest()) {
    return true;
  }
  if (!opts?.mutateConfig) {
    // Cheap unlocked pre-check so installs with no cliproxy refs in 1p.json avoid taking the config lock.
    try {
      if (!rewriteConfigSavedChoices(await readConfigWithAgents(), plan, profileMap).changed) {
        return true;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        return true;
      }
      // Fall through to locked mutateConfigFile on unexpected read race.
    }
  }
  try {
    const mutateFn = opts?.mutateConfig ?? mutateConfigFile;
    await mutateFn(
      (config) => {
        const res = rewriteConfigSavedChoices(config as PlainRecord, plan, profileMap);
        if (!res.changed) {
          return SKIP_WRITE;
        }
        for (const key of Object.keys(config)) {
          delete config[key];
        }
        Object.assign(config, res.next);
        return true as const;
      },
      { label: "virtual-account-saved-choices-migration" },
    );
    return true;
  } catch (err) {
    log.warn(`evt=virtual_account_saved_choices_config_rewrite_failed err=${String(err)}`);
    return false;
  }
}

/**
 * Rewrite saved router model choices in `1p.db` `agent_harness` rows (`model` and `models`)
 * via the canonical `agent-harness/store.ts` one-owner helper.
 */
export async function rewriteHarnessAgentsSavedChoices(
  plan: MigratedModelRefPlan,
  profileMap: ReadonlyMap<string, string>,
  deps?: {
    list?: () => AgentHarnessRow[];
    set?: (row: AgentHarnessRow) => Promise<void>;
  },
): Promise<boolean> {
  if (plan.chainRefsLower.size === 0 && plan.v1BareTightenChainRefsLower.size === 0 && profileMap.size === 0) {
    return true;
  }
  if (!deps?.list && !deps?.set && shouldSkipGlobalStoresInVitest()) {
    return true;
  }
  const rewriteModel = (model: string): string | undefined => {
    const moved = rewriteMigratedModelEntry(model, plan, profileMap, { expandChain: false });
    return moved && moved[0] && moved[0] !== model ? moved[0] : undefined;
  };
  const rewriteModels = (models: readonly string[]): string[] | undefined =>
    rewriteMigratedModelChain(models, plan, profileMap);

  if (!deps?.list && !deps?.set) {
    try {
      await rewriteAgentHarnessModels({ rewriteModel, rewriteModels });
      return true;
    } catch (err) {
      log.warn(`evt=virtual_account_saved_choices_harness_rewrite_failed err=${String(err)}`);
      return false;
    }
  }

  let rows: AgentHarnessRow[];
  try {
    rows = deps.list ? deps.list() : [];
  } catch (err) {
    log.warn(`evt=virtual_account_saved_choices_harness_read_failed err=${String(err)}`);
    return false;
  }
  if (!deps.set) {
    return true;
  }
  for (const row of rows) {
    let changed = false;
    let nextModel = row.model;
    if (typeof row.model === "string" && row.model.trim()) {
      const moved = rewriteModel(row.model);
      if (moved) {
        nextModel = moved;
        changed = true;
      }
    }
    const movedModels = row.models.length > 0 ? rewriteModels(row.models) : undefined;
    const nextModels = movedModels ?? row.models;
    if (movedModels) {
      changed = true;
    }
    if (!changed) {
      continue;
    }
    try {
      await deps.set({ ...row, model: nextModel, models: nextModels });
    } catch (err) {
      log.warn(`evt=virtual_account_saved_choices_harness_write_failed agent=${row.agentId} err=${String(err)}`);
      return false;
    }
  }
  return true;
}
