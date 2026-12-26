/**
 * Bounded migration redirect tables (`migrated_profiles` and `migrated_model_refs`)
 * in `routing.db`, backed by a revision-keyed in-memory cache so hot-path session
 * point reads are O(1) with zero SQLite queries and zero full session scans.
 */

import { isPlayerOneTrialProvider } from "../../canon/player-one-plans.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { normalizeProviderId } from "../provider-id.js";
import { openRoutingStoreHandle } from "./store.js";

const MAX_REDIRECT_HOPS = 4;

type RedirectCache = {
  generation: number;
  revision: number;
  profiles: ReadonlyMap<string, string>;
  modelRefs: ReadonlyMap<string, string>;
  modelRefsLower: ReadonlyMap<string, string>;
};

let cache: RedirectCache | null = null;

const EMPTY_MAP: ReadonlyMap<string, string> = new Map();

function normalizeModelRefLookupKey(raw: string): string {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0) {
    return trimmed.toLowerCase();
  }
  return `${trimmed.slice(0, slash).trim().toLowerCase()}/${trimmed.slice(slash + 1).trim()}`;
}

function getRedirectCache(): RedirectCache {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return {
      generation: -1,
      revision: -1,
      profiles: EMPTY_MAP,
      modelRefs: EMPTY_MAP,
      modelRefsLower: EMPTY_MAP,
    };
  }
  const revision = handle.revision();
  if (cache && cache.generation === handle.generation && cache.revision === revision) {
    return cache;
  }
  const profileRows = handle.stmt(`SELECT old_profile_id, new_profile_id FROM migrated_profiles`).all() as Array<{
    old_profile_id: string;
    new_profile_id: string;
  }>;
  const profiles = new Map<string, string>();
  for (const row of profileRows) {
    const oldId = row.old_profile_id.trim();
    const newId = row.new_profile_id.trim();
    if (oldId && newId && oldId !== newId) {
      profiles.set(oldId, newId);
    }
  }

  const modelRows = handle.stmt(`SELECT old_model_ref, new_model_ref FROM migrated_model_refs`).all() as Array<{
    old_model_ref: string;
    new_model_ref: string;
  }>;
  const modelRefs = new Map<string, string>();
  const modelRefsLower = new Map<string, string>();
  for (const row of modelRows) {
    const oldRef = row.old_model_ref.trim();
    const newRef = row.new_model_ref.trim();
    if (oldRef && newRef && oldRef !== newRef) {
      modelRefs.set(oldRef, newRef);
      modelRefsLower.set(normalizeModelRefLookupKey(oldRef), newRef);
    }
  }

  cache = {
    generation: handle.generation,
    revision,
    profiles,
    modelRefs,
    modelRefsLower,
  };
  return cache;
}

function resolveBounded(start: string, step: (key: string) => string | undefined): string | undefined {
  let current = start;
  let resolved: string | undefined;
  const visited = new Set<string>([start]);
  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop += 1) {
    const next = step(current);
    if (!next || next === current || visited.has(next)) {
      break;
    }
    visited.add(next);
    current = next;
    resolved = next;
  }
  return resolved;
}

// ── migrated_profiles ───────────────────────────────────────────────────────

/**
 * O(1) revision-cached lookup for a migrated legacy profile ID (e.g. `cliproxy:a1`
 * -> `anthropic:via:cliproxy:a1`). Returns undefined when not redirected.
 */
export function lookupMigratedProfile(profileId: string): string | undefined {
  const key = profileId.trim();
  if (!key) {
    return undefined;
  }
  const { profiles } = getRedirectCache();
  if (profiles.size === 0) {
    return undefined;
  }
  return resolveBounded(key, (id) => profiles.get(id));
}

/** Read the full bounded `migrated_profiles` redirect map. */
export function readMigratedProfiles(): ReadonlyMap<string, string> {
  return new Map(getRedirectCache().profiles);
}

/** Upsert one or more `oldProfileId -> newProfileId` redirect mappings atomically. */
export function writeMigratedProfiles(
  entries: Readonly<Record<string, string>> | ReadonlyArray<{ oldProfileId: string; newProfileId: string }>,
  now: number = Date.now(),
): number {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  const pairs: Array<{ oldProfileId: string; newProfileId: string }> = Array.isArray(entries)
    ? entries
    : Object.entries(entries).map(([oldProfileId, newProfileId]) => ({ oldProfileId, newProfileId }));
  const normalized: Array<{ oldId: string; newId: string }> = [];
  for (const pair of pairs) {
    const oldId = pair.oldProfileId.trim();
    const newId = pair.newProfileId.trim();
    if (!oldId || !newId) {
      throw new Error("invalid_migrated_profile_mapping");
    }
    if (oldId === newId) {
      continue;
    }
    normalized.push({ oldId, newId });
  }
  if (normalized.length === 0) {
    return 0;
  }
  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const upsert = handle.db.prepare(
      `INSERT INTO migrated_profiles (old_profile_id, new_profile_id, migrated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(old_profile_id) DO UPDATE SET
         new_profile_id = excluded.new_profile_id,
         migrated_at = excluded.migrated_at`,
    );
    for (const { oldId, newId } of normalized) {
      upsert.run(oldId, newId, now);
    }
    handle.db.exec("COMMIT");
  } catch (err) {
    handle.db.exec("ROLLBACK");
    throw err;
  }
  handle.bump();
  return normalized.length;
}

/** Remove one `migrated_profiles` mapping by old profile ID. */
export function deleteMigratedProfile(oldProfileId: string): boolean {
  const key = oldProfileId.trim();
  if (!key) {
    return false;
  }
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  const res = handle.db.prepare(`DELETE FROM migrated_profiles WHERE old_profile_id = ?`).run(key);
  const deleted = Number(res.changes ?? 0) > 0;
  if (deleted) {
    handle.bump();
  }
  return deleted;
}

/** Clear all rows from `migrated_profiles`. */
export function clearMigratedProfiles(): void {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  handle.db.exec(`DELETE FROM migrated_profiles`);
  handle.bump();
}

// ── migrated_model_refs ─────────────────────────────────────────────────────

/**
 * O(1) revision-cached lookup for a migrated legacy model ref (e.g.
 * `cliproxy/gemini-4-neon-xhigh` -> `google-antigravity/gemini-4-neon`).
 * Returns undefined when not redirected.
 */
export function lookupMigratedModelRef(modelRef: string): string | undefined {
  const key = modelRef.trim();
  if (!key) {
    return undefined;
  }
  const { modelRefs, modelRefsLower } = getRedirectCache();
  if (modelRefs.size === 0) {
    return undefined;
  }
  return resolveBounded(key, (ref) => modelRefs.get(ref) ?? modelRefsLower.get(normalizeModelRefLookupKey(ref)));
}

/** Read the full bounded `migrated_model_refs` redirect map. */
export function readMigratedModelRefs(): ReadonlyMap<string, string> {
  return new Map(getRedirectCache().modelRefs);
}

/** Upsert one or more `oldModelRef -> newModelRef` redirect mappings atomically. */
export function writeMigratedModelRefs(
  entries: Readonly<Record<string, string>> | ReadonlyArray<{ oldModelRef: string; newModelRef: string }>,
  now: number = Date.now(),
): number {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  const pairs: Array<{ oldModelRef: string; newModelRef: string }> = Array.isArray(entries)
    ? entries
    : Object.entries(entries).map(([oldModelRef, newModelRef]) => ({ oldModelRef, newModelRef }));
  const normalized: Array<{ oldRef: string; newRef: string }> = [];
  for (const pair of pairs) {
    const oldRef = pair.oldModelRef.trim();
    const newRef = pair.newModelRef.trim();
    if (!oldRef || !newRef || !oldRef.includes("/") || !newRef.includes("/")) {
      throw new Error("invalid_migrated_model_ref_mapping");
    }
    if (oldRef === newRef) {
      continue;
    }
    normalized.push({ oldRef, newRef });
  }
  if (normalized.length === 0) {
    return 0;
  }
  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const upsert = handle.db.prepare(
      `INSERT INTO migrated_model_refs (old_model_ref, new_model_ref, migrated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(old_model_ref) DO UPDATE SET
         new_model_ref = excluded.new_model_ref,
         migrated_at = excluded.migrated_at`,
    );
    for (const { oldRef, newRef } of normalized) {
      upsert.run(oldRef, newRef, now);
    }
    handle.db.exec("COMMIT");
  } catch (err) {
    handle.db.exec("ROLLBACK");
    throw err;
  }
  handle.bump();
  return normalized.length;
}

/** Remove one `migrated_model_refs` mapping by old model ref. */
export function deleteMigratedModelRef(oldModelRef: string): boolean {
  const key = oldModelRef.trim();
  if (!key) {
    return false;
  }
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  const res = handle.db.prepare(`DELETE FROM migrated_model_refs WHERE old_model_ref = ?`).run(key);
  const deleted = Number(res.changes ?? 0) > 0;
  if (deleted) {
    handle.bump();
  }
  return deleted;
}

/** Clear all rows from `migrated_model_refs`. */
export function clearMigratedModelRefs(): void {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  handle.db.exec(`DELETE FROM migrated_model_refs`);
  handle.bump();
}

export type PruneMigrationRedirectsParams = {
  /** Explicitly removed profile IDs (e.g. `cliproxy:default`, `anthropic:via:cliproxy:a1`). */
  profileIds?: Iterable<string>;
  /** Verified-empty provider IDs whose last account was removed (e.g. `cliproxy`). */
  providerIds?: Iterable<string>;
  /**
   * Profile IDs still present in the auth store. Redirects whose target profile is still live are kept
   * (unless the target profile itself is in `profileIds`).
   */
  liveProfileIds?: ReadonlySet<string>;
  /**
   * Fallback live-provider check when `liveProfileIds` is not supplied by the caller: protects redirects
   * whose target profile belongs to a provider that still holds live accounts.
   */
  hasLiveProvider?: (normalizedProviderId: string) => boolean;
};

export type PruneMigrationRedirectsResult = {
  profilesDeleted: number;
  modelRefsDeleted: number;
};

function profileIdProvider(profileId: string): string | undefined {
  const colon = profileId.indexOf(":");
  if (colon <= 0) {
    return undefined;
  }
  return normalizeProviderId(profileId.slice(0, colon)) || undefined;
}

function parseModelRefParts(raw: string): { provider?: string; profile?: string } {
  const { model, profile } = splitTrailingAuthProfile(raw);
  const slash = model.indexOf("/");
  const provider = slash > 0 && slash < model.length - 1 ? normalizeProviderId(model.slice(0, slash)) : undefined;
  return {
    provider: provider || undefined,
    profile: profile?.trim() || undefined,
  };
}

/**
 * Disconnect-time cleanup for `migrated_profiles` and `migrated_model_refs`: atomically deletes redirect
 * rows pointing at removed accounts, scoped to removed connections, or originating from / targeting
 * verified-empty providers whose target is no longer live. Never called at boot.
 */
export function pruneMigrationRedirects(params: PruneMigrationRedirectsParams): PruneMigrationRedirectsResult {
  const removedProfiles = new Set([...(params.profileIds ?? [])].map((id) => id.trim()).filter(Boolean));
  const removedProviders = new Set(
    [...(params.providerIds ?? [])]
      .map((id) => id.trim())
      .filter(Boolean)
      .map((id) => normalizeProviderId(id))
      .filter(Boolean),
  );
  if (removedProfiles.size === 0 && removedProviders.size === 0) {
    return { profilesDeleted: 0, modelRefsDeleted: 0 };
  }
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return { profilesDeleted: 0, modelRefsDeleted: 0 };
  }
  // Fast path: skip the write lock when both redirect tables are empty.
  const current = getRedirectCache();
  if (current.profiles.size === 0 && current.modelRefs.size === 0) {
    return { profilesDeleted: 0, modelRefsDeleted: 0 };
  }

  const hasExplicitLiveProfiles = params.liveProfileIds !== undefined;
  const liveProfiles = params.liveProfileIds;
  const hasLiveProvider = params.hasLiveProvider;
  const liveProvidersFromProfiles = new Set<string>();
  if (liveProfiles) {
    for (const profileId of liveProfiles) {
      if (removedProfiles.has(profileId)) {
        continue;
      }
      const provider = profileIdProvider(profileId);
      if (provider) {
        liveProvidersFromProfiles.add(provider);
      }
    }
  }
  const isProviderLive = (normalizedProvider: string): boolean => {
    if (removedProviders.has(normalizedProvider)) {
      return false;
    }
    return liveProvidersFromProfiles.has(normalizedProvider) || hasLiveProvider?.(normalizedProvider) === true;
  };
  const isProfileTargetLive = (targetProfileId: string): boolean => {
    if (removedProfiles.has(targetProfileId)) {
      return false;
    }
    if (hasExplicitLiveProfiles) {
      return liveProfiles!.has(targetProfileId);
    }
    const targetProvider = profileIdProvider(targetProfileId);
    return targetProvider !== undefined && isProviderLive(targetProvider);
  };
  const isModelRefTargetLive = (parts: { provider?: string; profile?: string }): boolean => {
    if (parts.profile !== undefined) {
      return isProfileTargetLive(parts.profile);
    }
    return parts.provider !== undefined && isProviderLive(parts.provider);
  };

  let profilesDeleted = 0;
  let modelRefsDeleted = 0;
  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const profileRows = handle.stmt(`SELECT old_profile_id, new_profile_id FROM migrated_profiles`).all() as Array<{
      old_profile_id: string;
      new_profile_id: string;
    }>;
    const profileMap = new Map<string, string>();
    for (const row of profileRows) {
      const oldId = row.old_profile_id.trim();
      const newId = row.new_profile_id.trim();
      if (oldId && newId && oldId !== newId) {
        profileMap.set(oldId, newId);
      }
    }
    const profileKeysToDelete: string[] = [];
    for (const row of profileRows) {
      const oldId = row.old_profile_id.trim();
      const newId = row.new_profile_id.trim();
      const terminalId = resolveBounded(oldId, (id) => profileMap.get(id)) ?? newId;
      const oldProvider = profileIdProvider(oldId);
      const newProvider = profileIdProvider(newId);
      const terminalProvider = profileIdProvider(terminalId);
      // Preserve trial-move redirects (`player-one-provider:<id> -> player-one-trial:<id>`) the same way
      // trial switches are kept (04-hosted-router.md:53), so "Use this plan" restores the same trial id
      // and older sessions still redirect cleanly.
      if (
        (newProvider !== undefined && isPlayerOneTrialProvider(newProvider)) ||
        (terminalProvider !== undefined && isPlayerOneTrialProvider(terminalProvider))
      ) {
        continue;
      }
      const targetRemoved = removedProfiles.has(newId) || removedProfiles.has(terminalId);
      const targetLive = isProfileTargetLive(newId) || isProfileTargetLive(terminalId);
      const oldRemoved = removedProfiles.has(oldId);
      const providerRemoved =
        (oldProvider !== undefined && removedProviders.has(oldProvider)) ||
        (newProvider !== undefined && removedProviders.has(newProvider)) ||
        (terminalProvider !== undefined && removedProviders.has(terminalProvider));
      if (targetRemoved || (!targetLive && (oldRemoved || providerRemoved))) {
        profileKeysToDelete.push(row.old_profile_id);
      }
    }
    if (profileKeysToDelete.length > 0) {
      const delProfile = handle.db.prepare(`DELETE FROM migrated_profiles WHERE old_profile_id = ?`);
      for (const oldProfileId of profileKeysToDelete) {
        profilesDeleted += Number(delProfile.run(oldProfileId).changes ?? 0);
      }
    }

    const modelRows = handle.stmt(`SELECT old_model_ref, new_model_ref FROM migrated_model_refs`).all() as Array<{
      old_model_ref: string;
      new_model_ref: string;
    }>;
    const modelMap = new Map<string, string>();
    const modelMapLower = new Map<string, string>();
    for (const row of modelRows) {
      const oldRef = row.old_model_ref.trim();
      const newRef = row.new_model_ref.trim();
      if (oldRef && newRef && oldRef !== newRef) {
        modelMap.set(oldRef, newRef);
        modelMapLower.set(normalizeModelRefLookupKey(oldRef), newRef);
      }
    }
    const modelKeysToDelete: string[] = [];
    for (const row of modelRows) {
      const oldRef = row.old_model_ref.trim();
      const newRef = row.new_model_ref.trim();
      const terminalRef =
        resolveBounded(oldRef, (ref) => modelMap.get(ref) ?? modelMapLower.get(normalizeModelRefLookupKey(ref))) ??
        newRef;
      const oldParts = parseModelRefParts(oldRef);
      const newParts = parseModelRefParts(newRef);
      const terminalParts = parseModelRefParts(terminalRef);

      const targetProfileRemoved =
        (newParts.profile !== undefined && removedProfiles.has(newParts.profile)) ||
        (terminalParts.profile !== undefined && removedProfiles.has(terminalParts.profile));
      const sourceProfileRemoved = oldParts.profile !== undefined && removedProfiles.has(oldParts.profile);
      const targetLive = isModelRefTargetLive(newParts) || isModelRefTargetLive(terminalParts);
      const sourceProviderRemoved = oldParts.provider !== undefined && removedProviders.has(oldParts.provider);
      const targetProviderRemoved =
        (newParts.provider !== undefined && removedProviders.has(newParts.provider)) ||
        (terminalParts.provider !== undefined && removedProviders.has(terminalParts.provider));

      if (
        targetProfileRemoved ||
        sourceProfileRemoved ||
        (!targetLive && (sourceProviderRemoved || targetProviderRemoved))
      ) {
        modelKeysToDelete.push(row.old_model_ref);
      }
    }
    if (modelKeysToDelete.length > 0) {
      const delModel = handle.db.prepare(`DELETE FROM migrated_model_refs WHERE old_model_ref = ?`);
      for (const oldModelRef of modelKeysToDelete) {
        modelRefsDeleted += Number(delModel.run(oldModelRef).changes ?? 0);
      }
    }
    handle.db.exec("COMMIT");
  } catch (err) {
    handle.db.exec("ROLLBACK");
    throw err;
  }
  if (profilesDeleted > 0 || modelRefsDeleted > 0) {
    handle.bump();
  }
  return { profilesDeleted, modelRefsDeleted };
}

// ── Idempotent virtual-account migration marker ─────────────────────────────

export const VIRTUAL_ACCOUNT_MIGRATION_V1_KEY = "virtualAccountMigrationV1";

export type VirtualAccountMigrationMarker = {
  version: 1;
  completedAt: number;
  migratedCount: number;
};

/** Read the idempotent `virtualAccountMigrationV1` completion marker from `routing_settings`. */
export function readVirtualAccountMigrationMarker(): VirtualAccountMigrationMarker | undefined {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return undefined;
  }
  const row = handle
    .stmt(`SELECT value_json FROM routing_settings WHERE key = ?`)
    .get(VIRTUAL_ACCOUNT_MIGRATION_V1_KEY) as { value_json: string } | undefined;
  if (!row?.value_json) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(row.value_json) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).version === 1
    ) {
      const rec = parsed as Record<string, unknown>;
      return {
        version: 1,
        completedAt: typeof rec.completedAt === "number" && Number.isFinite(rec.completedAt) ? rec.completedAt : 0,
        migratedCount:
          typeof rec.migratedCount === "number" && Number.isFinite(rec.migratedCount) ? rec.migratedCount : 0,
      };
    }
  } catch {
    // corrupt marker treated as absent so migration can verify cleanly
  }
  return undefined;
}

/** Persist the idempotent `virtualAccountMigrationV1` marker in `routing_settings`. */
export function writeVirtualAccountMigrationMarker(marker: VirtualAccountMigrationMarker): void {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  handle.db
    .prepare(
      `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    )
    .run(VIRTUAL_ACCOUNT_MIGRATION_V1_KEY, JSON.stringify(marker));
  handle.bump();
}

/** Test isolation only: clear the `virtualAccountMigrationV1` marker (and saved-choices replay marker). */
export function clearVirtualAccountMigrationMarkerForTests(): void {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return;
  }
  handle.db
    .prepare(`DELETE FROM routing_settings WHERE key IN (?, ?)`)
    .run(VIRTUAL_ACCOUNT_MIGRATION_V1_KEY, VIRTUAL_ACCOUNT_SAVED_CHOICES_V1_KEY);
  handle.bump();
}

// ── Idempotent saved-choices migration replay marker ────────────────────────

export const VIRTUAL_ACCOUNT_SAVED_CHOICES_V1_KEY = "virtualAccountSavedChoicesV1";

/**
 * Current saved-choices replay schema version:
 * - v1: initial Fix B replay (bare `upstream/model` refs)
 * - v2: payer-affinity-preserving `@<viaProfileId>` refs + safe v1 tightening
 */
export const VIRTUAL_ACCOUNT_SAVED_CHOICES_CURRENT_VERSION = 2 as const;

export type VirtualAccountSavedChoicesMarker = {
  version: 1 | 2;
  completedAt: number;
  modelRefCount: number;
};

/** Read the idempotent `virtualAccountSavedChoicesV1` completion marker from `routing_settings`. */
export function readVirtualAccountSavedChoicesMarker(): VirtualAccountSavedChoicesMarker | undefined {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return undefined;
  }
  const row = handle
    .stmt(`SELECT value_json FROM routing_settings WHERE key = ?`)
    .get(VIRTUAL_ACCOUNT_SAVED_CHOICES_V1_KEY) as { value_json: string } | undefined;
  if (!row?.value_json) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(row.value_json) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      ((parsed as Record<string, unknown>).version === 1 || (parsed as Record<string, unknown>).version === 2)
    ) {
      const rec = parsed as Record<string, unknown>;
      return {
        version: rec.version as 1 | 2,
        completedAt: typeof rec.completedAt === "number" && Number.isFinite(rec.completedAt) ? rec.completedAt : 0,
        modelRefCount:
          typeof rec.modelRefCount === "number" && Number.isFinite(rec.modelRefCount) ? rec.modelRefCount : 0,
      };
    }
  } catch {
    // corrupt marker treated as absent so replay can run cleanly
  }
  return undefined;
}

/** Persist the idempotent `virtualAccountSavedChoicesV1` marker in `routing_settings`. */
export function writeVirtualAccountSavedChoicesMarker(marker: VirtualAccountSavedChoicesMarker): void {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  handle.db
    .prepare(
      `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    )
    .run(VIRTUAL_ACCOUNT_SAVED_CHOICES_V1_KEY, JSON.stringify(marker));
  handle.bump();
}

/** Test isolation only: clear the `virtualAccountSavedChoicesV1` marker. */
export function clearVirtualAccountSavedChoicesMarkerForTests(): void {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return;
  }
  handle.db.prepare(`DELETE FROM routing_settings WHERE key = ?`).run(VIRTUAL_ACCOUNT_SAVED_CHOICES_V1_KEY);
  handle.bump();
}

// ── Notices still to ring for routers whose plain connection was switched off ──

const ROUTER_SWITCH_OFF_NOTICE_PREFIX = "routerSwitchOffNotice:";

/**
 * The notices still to ring, by the router's connection profile id: one row each in `routing_settings`, so two routers
 * never write over each other. The value is the caller's to check (`auth-profiles/router-switch-off.ts`). Throws when
 * the store is unavailable, so a caller never mistakes that for no notice.
 */
export function readRouterSwitchOffNotices(): Map<string, unknown> {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  const rows = handle
    .stmt(`SELECT key, value_json FROM routing_settings WHERE key LIKE ? ORDER BY key`)
    .all(`${ROUTER_SWITCH_OFF_NOTICE_PREFIX}%`) as Array<{ key: string; value_json: string }>;
  const out = new Map<string, unknown>();
  for (const row of rows) {
    try {
      out.set(row.key.slice(ROUTER_SWITCH_OFF_NOTICE_PREFIX.length), JSON.parse(row.value_json) as unknown);
    } catch {
      // An unreadable row says nothing; the next switch-off of that router replaces it.
    }
  }
  return out;
}

/** Saves one router's notice, or with none removes it. Routing itself reads none of this, so no revision is bumped. */
export function writeRouterSwitchOffNotice(connectionProfileId: string, notice: object | undefined): void {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  const key = `${ROUTER_SWITCH_OFF_NOTICE_PREFIX}${connectionProfileId}`;
  if (!notice) {
    handle.db.prepare(`DELETE FROM routing_settings WHERE key = ?`).run(key);
    return;
  }
  handle.db
    .prepare(
      `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    )
    .run(key, JSON.stringify(notice));
}
