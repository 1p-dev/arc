/**
 * Saved-choice migration helpers for virtual-account cutover and boot-time replay.
 *
 * When a router connection's shared unpinned profile (`cliproxy:default`) is turned off for
 * automatic routing (`not_routable`, D-1203 §6), every saved model choice naming that router
 * (`cliproxy/<model>[thinking][@profile]` or `cliproxy/<prefix>/<model>`) must move onto the
 * real upstream models served by that router's synced virtual accounts:
 * - Only synced virtual accounts belonging to the router connection are considered (never direct
 *   accounts, and never modifying any account's billing/routability).
 * - Multi-upstream pooled refs (e.g. `cliproxy/claude-opus-5-5` served by both `anthropic` and
 *   `google-antigravity` via-accounts) expand in chains in Default Pool order (routable synced
 *   via-accounts ahead of held ones), and resolve deterministically to the first target in
 *   single-ref slots / `migrated_model_refs` for lazy O(1) session pin redirects.
 * - Models with zero synced virtual accounts serving them are left untouched so routing reports
 *   them plainly rather than silently swapping to another model.
 * - Trailing thinking levels (`[high]`, `[xhigh]`, …) and `@profile` suffixes (remapped via
 *   `migrated_profiles`, or dropped when naming the disabled parent connection) are preserved.
 */

import fs from "node:fs/promises";
import { formatChainEntry, splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { resolvePlayerOneConfigPath } from "../../canon/paths.js";
import { composeAgentsIntoConfig, mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { rewriteAgentHarnessModels, type AgentHarnessRow } from "../agent-harness/store.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import type { RoutingReferenceRewrite } from "../routing/store.js";
import { readAccountPlace } from "./routability.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

const log = createSubsystemLogger("virtual-account-migration");

const SKIPPED_CONFIG_PATHS = new Set(["models.providers", "auth", "plugins"]);

type PlainRecord = Record<string, unknown>;

export type MigratedModelRefPlan = {
  /** Deterministic 1:1 target per legacy ref (for `migrated_model_refs`, single-ref slots, kind order/switches). */
  singleRefs: Record<string, string>;
  /** Ordered 1:N targets per legacy ref (for chains: default, rules, routing profiles/lists, fallbacks, pool auto). */
  chainRefs: Record<string, string[]>;
  /** Exact unambiguous 1:1 subset (single upstream provider only). */
  unambiguousRefs: Record<string, string>;
  /** Lowercased lookup maps for O(1) case-insensitive rewrites. */
  singleRefsLower: ReadonlyMap<string, string>;
  chainRefsLower: ReadonlyMap<string, readonly string[]>;
};

type CandidateTarget = {
  target: string;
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

function providerOfModelRef(ref: string): string | undefined {
  const slash = ref.indexOf("/");
  if (slash <= 0) {
    return undefined;
  }
  const raw = ref.slice(0, slash).trim();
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

function isVirtualAccountRoutableForChat(store: AuthProfileStore, profileId: string): boolean {
  return readAccountPlace(store, profileId, "chat") !== "not_routable" && !store.operatorDisabled?.[profileId];
}

/**
 * Build the complete saved-choice redirect plan from synced virtual accounts in `store`,
 * ordered by `defaultPoolAccountOrder`, merged with any already-persisted `existingModelRefs`.
 *
 * Triggered strictly by migration state (presence of synced `:via:` virtual accounts or
 * persisted `migrated_model_refs`), never by whether the parent connection (`cliproxy:default`)
 * is currently `routable` or `not_routable`. Direct accounts are never added and billing /
 * account-place switches are never altered.
 */
export function buildMigratedModelRefPlan(params: {
  store: AuthProfileStore;
  defaultPoolAccountOrder?: readonly string[];
  connectionProfileIds?: readonly string[];
  existingModelRefs?: ReadonlyMap<string, string>;
}): MigratedModelRefPlan {
  const { store } = params;
  const profiles = store.profiles ?? {};
  const poolRankByProfile = new Map<string, number>();
  (params.defaultPoolAccountOrder ?? []).forEach((id, index) => {
    const trimmed = id.trim();
    if (trimmed && !poolRankByProfile.has(trimmed)) {
      poolRankByProfile.set(trimmed, index);
    }
  });
  const filterConnections =
    params.connectionProfileIds && params.connectionProfileIds.length > 0
      ? new Set(params.connectionProfileIds.map((id) => id.trim()).filter(Boolean))
      : undefined;

  const virtuals: Array<{
    profileId: string;
    credential: VirtualAccountCredential;
    connectionProvider: string;
    poolRank: number;
    routable: boolean;
  }> = [];

  let fallbackRank = poolRankByProfile.size + 1;
  for (const [profileId, credential] of Object.entries(profiles)) {
    if (!isVirtualAccountCredential(credential) || credential.servedModels.length === 0) {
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
      connectionProvider: connProvider,
      poolRank,
      routable: isVirtualAccountRoutableForChat(store, profileId),
    });
  }

  const orderedVirtuals = virtuals.toSorted((a, b) => a.poolRank - b.poolRank);

  const buckets = new Map<string, { displayOld: string; targets: Map<string, CandidateTarget> }>();
  const addCandidate = (oldRef: string, target: string, routable: boolean, poolRank: number): void => {
    if (!oldRef || !target || oldRef.toLowerCase() === target.toLowerCase()) {
      return;
    }
    const oldKey = oldRef.toLowerCase();
    let bucket = buckets.get(oldKey);
    if (!bucket) {
      bucket = { displayOld: oldRef, targets: new Map() };
      buckets.set(oldKey, bucket);
    }
    const targetKey = target.toLowerCase();
    const existing = bucket.targets.get(targetKey);
    if (!existing) {
      bucket.targets.set(targetKey, { target, routable, poolRank });
    } else {
      existing.routable = existing.routable || routable;
      if (poolRank < existing.poolRank) {
        existing.poolRank = poolRank;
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
      const target = `${upstream}/${canonical}`;
      addCandidate(`${item.connectionProvider}/${canonical}`, target, item.routable, item.poolRank);
      if (prefix) {
        addCandidate(`${item.connectionProvider}/${prefix}/${canonical}`, target, item.routable, item.poolRank);
      }
      const wire = item.credential.wireModelIds?.[canonical]?.trim();
      if (wire && wire !== canonical) {
        addCandidate(`${item.connectionProvider}/${wire}`, target, item.routable, item.poolRank);
        if (prefix) {
          addCandidate(`${item.connectionProvider}/${prefix}/${wire}`, target, item.routable, item.poolRank);
        }
      }
    }
  }

  const singleRefs: Record<string, string> = {};
  const chainRefs: Record<string, string[]> = {};
  const unambiguousRefs: Record<string, string> = {};
  const singleRefsLower = new Map<string, string>();
  const chainRefsLower = new Map<string, readonly string[]>();

  for (const [oldKey, { displayOld, targets }] of buckets) {
    const ordered = [...targets.values()]
      .toSorted((a, b) => {
        if (a.routable !== b.routable) {
          return a.routable ? -1 : 1;
        }
        return a.poolRank - b.poolRank;
      })
      .map((entry) => entry.target);
    const first = ordered[0];
    if (!first) {
      continue;
    }
    singleRefs[displayOld] = first;
    chainRefs[displayOld] = ordered;
    singleRefsLower.set(oldKey, first);
    chainRefsLower.set(oldKey, ordered);
    if (ordered.length === 1) {
      unambiguousRefs[displayOld] = first;
    }
  }

  for (const [rawOld, rawNew] of params.existingModelRefs ?? []) {
    const oldRef = rawOld.trim();
    const newRef = rawNew.trim();
    if (!oldRef || !newRef || oldRef.toLowerCase() === newRef.toLowerCase()) {
      continue;
    }
    const oldKey = oldRef.toLowerCase();
    if (singleRefsLower.has(oldKey)) {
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
  };
}

function normalizeEntryDedupKey(entry: string): string {
  return splitTrailingThinkingLevel(entry).ref.trim().toLowerCase();
}

/**
 * Rewrite one saved model entry (`provider/model[@profile][thinking]`), preserving its
 * trailing thinking level and remapping any migrated `@profile`.
 *
 * Returns undefined when the entry is untouched (including malformed thinking levels or
 * models with zero synced virtual accounts serving them).
 */
export function rewriteMigratedModelEntry(
  entry: string,
  plan: MigratedModelRefPlan,
  profileMap: ReadonlyMap<string, string>,
  opts?: { expandChain?: boolean },
): string[] | undefined {
  const { ref, thinking, invalidThinking } = splitTrailingThinkingLevel(entry);
  if (invalidThinking !== undefined) {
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

  const remappedProfile = profile ? profileMap.get(profile) : undefined;
  const oldModelProvider = providerOfModelRef(bareModel);
  const bareKey = bareModel.toLowerCase();

  const allTargets = plan.chainRefsLower.get(bareKey);
  const remappedProfileProvider = remappedProfile ? providerOfProfileId(remappedProfile) : undefined;
  let targetModels: readonly string[] | undefined;
  // If the entry carried an explicit migrated `@profile`, narrow any multi-upstream pooled ref
  // to the upstream provider that owns the remapped profile (never mismatching provider & profile).
  if (remappedProfileProvider && allTargets && allTargets.length > 0) {
    const narrowed = allTargets.filter((candidate) => providerOfModelRef(candidate) === remappedProfileProvider);
    if (narrowed.length > 0) {
      targetModels = opts?.expandChain ? narrowed : [narrowed[0]];
    }
  }
  if (!targetModels) {
    if (opts?.expandChain) {
      targetModels = allTargets;
    } else {
      const single = plan.singleRefsLower.get(bareKey);
      targetModels = single ? [single] : undefined;
    }
  }

  const modelChanged = Boolean(targetModels && targetModels.length > 0);
  const resolvedModels = modelChanged ? targetModels! : [bareModel];

  let nextProfile = remappedProfile ?? profile;
  let profileChanged = Boolean(remappedProfile && remappedProfile !== profile);
  if (modelChanged && profile && !remappedProfile && oldModelProvider) {
    // Drop a stale parent-connection pin (e.g. `@cliproxy:default`) when the model moves to
    // its real upstream provider, so the active pool selects the synced via-account instead.
    const profileProvider = providerOfProfileId(profile);
    if (profileProvider === oldModelProvider) {
      nextProfile = undefined;
      profileChanged = true;
    }
  }

  if (!modelChanged && !profileChanged) {
    return undefined;
  }

  return resolvedModels.map((targetModel) => {
    const withProfile = nextProfile ? `${targetModel}@${nextProfile}` : targetModel;
    return formatChainEntry(withProfile, thinking);
  });
}

/**
 * Rewrite an ordered model chain, expanding multi-upstream pooled router refs in Default Pool
 * order while preserving `[thinking]` and `@profile`, and deduplicating (earlier entry wins).
 */
export function rewriteMigratedModelChain(
  models: readonly string[],
  plan: MigratedModelRefPlan,
  profileMap: ReadonlyMap<string, string>,
): string[] | undefined {
  if (plan.chainRefsLower.size === 0 && profileMap.size === 0) {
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

/** Rewrite a `|`-joined `kindSeed:*` value, or return undefined when unchanged. */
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
    const moved = rewriteMigratedModelEntry(part, plan, profileMap, { expandChain: false });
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
      const moved = rewriteMigratedModelEntry(key, plan, profileMap, { expandChain: false });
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
    const targets = rewriteMigratedModelEntry(key, plan, profileMap, { expandChain: true });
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

  // Handle `{ provider, model }` pairs (e.g. `tools.media.*.models[]`, including `a8/model` prefixed model IDs).
  if (
    typeof node.provider === "string" &&
    typeof node.model === "string" &&
    node.provider.trim() &&
    node.model.trim() &&
    providerOfModelRef(node.model.trim()) !== normalizeProviderIdForAuth(node.provider)
  ) {
    const combined = `${node.provider.trim()}/${node.model.trim()}`;
    const moved = rewriteMigratedModelEntry(combined, plan, profileMap, { expandChain: false });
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
  if (plan.chainRefsLower.size === 0 && profileMap.size === 0) {
    return { next: config, changed: false };
  }
  const next = structuredClone(config);
  const changed = walkConfigNode(next, "", plan, profileMap);
  return { next: changed ? next : config, changed };
}

function shouldSkipGlobalStoresInVitest(): boolean {
  if (!process.env.VITEST) {
    return false;
  }
  return !process.env.PLAYER_ONE_CONFIG_PATH?.trim() && !process.env.PLAYER_ONE_STATE_DIR?.trim();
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
  if (plan.chainRefsLower.size === 0 && profileMap.size === 0) {
    return true;
  }
  if (!opts?.mutateConfig && shouldSkipGlobalStoresInVitest()) {
    return true;
  }
  if (!opts?.mutateConfig) {
    // Cheap unlocked pre-check so installs with no cliproxy refs in 1p.json avoid taking the config lock.
    try {
      const raw = await fs.readFile(resolvePlayerOneConfigPath(), "utf-8");
      const parsed = composeAgentsIntoConfig(JSON.parse(raw) as PlainRecord);
      if (!rewriteConfigSavedChoices(parsed, plan, profileMap).changed) {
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
  if (plan.chainRefsLower.size === 0 && profileMap.size === 0) {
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
