/**
 * Bounded migration redirect tables (`migrated_profiles` and `migrated_model_refs`)
 * in `routing.db`, backed by a revision-keyed in-memory cache so hot-path session
 * point reads are O(1) with zero SQLite queries and zero full session scans.
 */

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
  const profileRows = handle
    .stmt(`SELECT old_profile_id, new_profile_id FROM migrated_profiles`)
    .all() as Array<{ old_profile_id: string; new_profile_id: string }>;
  const profiles = new Map<string, string>();
  for (const row of profileRows) {
    const oldId = row.old_profile_id.trim();
    const newId = row.new_profile_id.trim();
    if (oldId && newId && oldId !== newId) {
      profiles.set(oldId, newId);
    }
  }

  const modelRows = handle
    .stmt(`SELECT old_model_ref, new_model_ref FROM migrated_model_refs`)
    .all() as Array<{ old_model_ref: string; new_model_ref: string }>;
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

function resolveBounded(
  start: string,
  step: (key: string) => string | undefined,
): string | undefined {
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
  return resolveBounded(
    key,
    (ref) => modelRefs.get(ref) ?? modelRefsLower.get(normalizeModelRefLookupKey(ref)),
  );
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
