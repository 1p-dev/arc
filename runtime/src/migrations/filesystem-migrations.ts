/**
 * One-time filesystem migrations: auth-store centralisation and merge, atomic
 * JSON and file publication, directory-to-symlink migration, and the
 * marker-gated recovery sweep.
 *
 * Moved here from `plugin/shared/filesystem-migrations.mjs` in plugin-migration
 * chunk 11 (2026-08-29), beside the migration runner, on the coordinator's
 * ruling. It is NOT a registered `PlayerOneMigration`: `registry.ts` lists those
 * explicitly and this module is a library the callers below drive directly.
 *
 * Callers: `config/` and the boot path through the
 * `player-one/plugin-sdk/player-one-filesystem-migrations` seam -- `plugin/src/auth-
 * profiles-link.ts` (chunk 11), `plugin/src/operator-channel-store.ts`
 * (chunk 16) and `ops/deploy/docker-setup.mjs`, the container pre-flight
 * script, which runs as a plain node script before the runtime starts and
 * resolves the seam through the image's `node_modules/player-one -> /app` symlink.
 *
 * THE CONVERSION IS ANNOTATION-ONLY. Every function body is the `.mjs`'s,
 * unchanged: reversing the annotations reproduces that file byte for byte
 * (checked at the move). Internals are therefore typed as loosely as the
 * JavaScript was -- `any` on helper parameters, `Record<string, any>` on the
 * accumulators it indexed by computed key -- because a tighter type here would
 * be a rewrite of semantics on a boot-critical path that publishes credentials
 * and replaces directories with symlinks. The EXPORTED contract is precise:
 * those signatures are adopted verbatim from the hand-written mirror the
 * plugin shipped with (`filesystem-migrations.d.mts`), which was the only view
 * any caller ever had of this module. Tightening the internals is separate
 * work with its own tests, not part of a move.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

function isPlainObject(value: any) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clone(value: any) {
  return structuredClone(value);
}

function stableValue(value: any): any {
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }
  if (!isPlainObject(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.keys(value)
      .toSorted()
      .map((key): [string, any] => [key, stableValue(value[key])]),
  );
}

function stableJson(value: any) {
  return JSON.stringify(stableValue(value));
}

function sameValue(left: any, right: any) {
  return stableJson(left) === stableJson(right);
}

function assertAuthStore(value: any, filePath = "auth store") {
  if (!isPlainObject(value) || !isPlainObject(value.profiles)) {
    throw new Error(`${filePath} is not a valid auth profile store`);
  }
  return value;
}

function readAuthStore(filePath: any) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error: any) {
    throw new Error(`cannot read ${filePath}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  return assertAuthStore(parsed, filePath);
}

function collisionProfileId(profileId: any, credential: any, profiles: any) {
  const base = `${profileId}:recovered`;
  let candidate = base;
  let suffix = 2;
  while (profiles[candidate] && !sameValue(profiles[candidate], credential)) {
    candidate = `${base}:${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function credentialExpires(credential: any) {
  return credential?.type === "oauth" && typeof credential.expires === "number"
    ? credential.expires
    : Number.NEGATIVE_INFINITY;
}

function appendUnique(values: any, value: any) {
  if (!values.includes(value)) {
    values.push(value);
  }
}

function mergeObjectMissing(target: any, source: any) {
  for (const [key, value] of Object.entries(source)) {
    if (!(key in target)) {
      target[key] = clone(value);
    } else if (isPlainObject(target[key]) && isPlainObject(value)) {
      mergeObjectMissing(target[key], value);
    }
  }
}

function mergeProfileMetadataEntry(target: any, profileId: any, value: any) {
  if (!Object.prototype.hasOwnProperty.call(target, profileId)) {
    target[profileId] = clone(value);
    return true;
  }
  if (!isPlainObject(target[profileId]) || !isPlainObject(value)) {
    return false;
  }
  const before = stableJson(target[profileId]);
  mergeObjectMissing(target[profileId], value);
  return before !== stableJson(target[profileId]);
}

function moveProfileMetadataEntry(store: any, key: any, profileId: any, recoveredId: any) {
  const metadata = store[key];
  if (!isPlainObject(metadata) || !Object.prototype.hasOwnProperty.call(metadata, profileId)) {
    return false;
  }
  const changed = mergeProfileMetadataEntry(metadata, recoveredId, metadata[profileId]);
  delete metadata[profileId];
  return changed || profileId !== recoveredId;
}

function credentialProvider(credential: any) {
  if (!isPlainObject(credential) || typeof credential.provider !== "string") {
    return undefined;
  }
  const provider = credential.provider.trim();
  return provider || undefined;
}

function setReconciledMetadata(store: any, key: any, value: any) {
  if (Object.keys(value).length > 0) {
    store[key] = value;
  } else {
    delete store[key];
  }
}

/**
 * Profile ids an operator removal tombstone still applies to. A tombstone keeps
 * a removed sign-in from being re-imported from a host CLI login. A router's
 * account later synced under the same id (a credential carrying `via`) is not
 * that sign-in: the tombstone does not apply to it, and it is never removed for
 * it (T-1206: a router account was lost on every restart this way).
 */
function externalCliRemovedProfileIds(store: any) {
  const ids = new Set(isPlainObject(store.externalCliRemoved) ? Object.keys(store.externalCliRemoved) : []);
  const profiles = isPlainObject(store.profiles) ? store.profiles : {};
  for (const profileId of ids) {
    if (isRouterAccountCredential(profiles[profileId])) {
      ids.delete(profileId);
    }
  }
  return ids;
}

function isRouterAccountCredential(credential: any): boolean {
  return (
    isPlainObject(credential) &&
    isPlainObject(credential.via) &&
    typeof credential.via.connectionProfileId === "string" &&
    credential.via.connectionProfileId.trim().length > 0
  );
}

function removeTombstonedProfileReferences(store: any, tombstonedProfileIds: any) {
  if (tombstonedProfileIds.size === 0) {
    return false;
  }
  const before = stableJson(store);
  for (const profileId of tombstonedProfileIds) {
    delete store.profiles[profileId];
  }

  if (isPlainObject(store.order)) {
    for (const [provider, profileIds] of Object.entries(store.order)) {
      if (!Array.isArray(profileIds)) {
        continue;
      }
      const retained = profileIds.filter(
        (profileId) => typeof profileId !== "string" || !tombstonedProfileIds.has(profileId),
      );
      if (retained.length > 0) {
        store.order[provider] = retained;
      } else {
        delete store.order[provider];
      }
    }
    if (Object.keys(store.order).length === 0) {
      delete store.order;
    }
  }

  if (isPlainObject(store.lastGood)) {
    for (const [provider, profileId] of Object.entries(store.lastGood)) {
      if (typeof profileId === "string" && tombstonedProfileIds.has(profileId)) {
        delete store.lastGood[provider];
      }
    }
    if (Object.keys(store.lastGood).length === 0) {
      delete store.lastGood;
    }
  }

  for (const key of ["usageStats", "accounts"]) {
    if (!isPlainObject(store[key])) {
      continue;
    }
    for (const profileId of tombstonedProfileIds) {
      delete store[key][profileId];
    }
    if (Object.keys(store[key]).length === 0) {
      delete store[key];
    }
  }

  return before !== stableJson(store);
}

/** Remove tombstoned profiles and references to credentials absent from the final store. */
function reconcileAuthProfileStoreMetadata(storeInput: any) {
  const store = clone(assertAuthStore(storeInput));
  removeTombstonedProfileReferences(store, externalCliRemovedProfileIds(store));
  // A tombstone whose id now holds a router account no longer guards anything there (the router sync drops it
  // too); left in place it keeps the account out of health checks until the next sync (T-1206 review P3).
  if (isPlainObject(store.externalCliRemoved)) {
    for (const profileId of Object.keys(store.externalCliRemoved)) {
      if (isRouterAccountCredential(store.profiles[profileId])) {
        delete store.externalCliRemoved[profileId];
      }
    }
    if (Object.keys(store.externalCliRemoved).length === 0) {
      delete store.externalCliRemoved;
    }
  }
  const profiles = store.profiles;
  const hasProfile = (profileId: any) => Object.prototype.hasOwnProperty.call(profiles, profileId);

  const order: Record<string, any> = {};
  const orderedProfiles = new Set();
  if (isPlainObject(store.order)) {
    for (const [storedProvider, profileIds] of Object.entries(store.order)) {
      if (!Array.isArray(profileIds)) {
        continue;
      }
      for (const profileId of profileIds) {
        if (typeof profileId !== "string" || !hasProfile(profileId) || orderedProfiles.has(profileId)) {
          continue;
        }
        const provider = credentialProvider(profiles[profileId]) ?? storedProvider.trim();
        if (!provider) {
          continue;
        }
        if (!Array.isArray(order[provider])) {
          order[provider] = [];
        }
        order[provider].push(profileId);
        orderedProfiles.add(profileId);
      }
    }
  }
  setReconciledMetadata(store, "order", order);

  const lastGood: Record<string, any> = {};
  if (isPlainObject(store.lastGood)) {
    for (const [storedProvider, profileId] of Object.entries(store.lastGood)) {
      if (typeof profileId !== "string" || !hasProfile(profileId)) {
        continue;
      }
      const provider = credentialProvider(profiles[profileId]) ?? storedProvider.trim();
      if (!provider || Object.prototype.hasOwnProperty.call(lastGood, provider)) {
        continue;
      }
      lastGood[provider] = profileId;
    }
  }
  setReconciledMetadata(store, "lastGood", lastGood);

  for (const key of ["usageStats", "accounts"]) {
    const metadata: Record<string, any> = {};
    if (isPlainObject(store[key])) {
      for (const [profileId, value] of Object.entries(store[key])) {
        if (hasProfile(profileId)) {
          metadata[profileId] = clone(value);
        }
      }
    }
    setReconciledMetadata(store, key, metadata);
  }

  // externalCliRemoved is intentionally not profile-scoped cleanup data. A
  // tombstone normally outlives its removed profile so host CLI sync cannot
  // recreate that login on the next boot.
  return { store, changed: !sameValue(store, storeInput) };
}

/**
 * Merge two auth stores without dropping non-tombstoned colliding credentials.
 * The canonical profile id stays stable. A different credential is retained
 * under a deterministic recovery id; for OAuth, the later expiry remains on the
 * stable id because it is the best available freshness signal. A removal
 * tombstone in either store suppresses that exact profile and its metadata.
 */
/**
 * The exported contract, adopted verbatim from the hand-written type mirror
 * this module shipped with as `plugin/shared/filesystem-migrations.d.mts`.
 * That file was the plugin's only view of these functions, so it -- not a
 * fresh reading of the bodies -- is the honest source for these signatures.
 * Internals stay loosely typed on purpose: see the module header.
 */
export type AuthStoreMigrationCollision = {
  profileId: string;
  recoveredId: string;
  selected: "canonical" | "source";
};

export type FilesystemRecoveryStats = {
  recovered: number;
  retained: number;
  skippedLinks: number;
  failed: number;
};

export type FilesystemRecoveryEntry = {
  kind: "file" | "tree" | "sqlite";
  source: string;
  target: string;
  label: string;
};

export function mergeAuthProfileStores(
  canonicalInput: Record<string, unknown> & { profiles: Record<string, unknown> },
  sourceInput: Record<string, unknown> & { profiles: Record<string, unknown> },
): {
  store: Record<string, unknown> & { profiles: Record<string, unknown> };
  changed: boolean;
  collisions: AuthStoreMigrationCollision[];
  supersededTombstones: string[];
} {
  const canonical = clone(assertAuthStore(canonicalInput));
  const source = assertAuthStore(sourceInput);
  const profileIdMap = new Map();
  const collisions: AuthStoreMigrationCollision[] = [];
  let changed = false;

  const mergedVersion = Math.max(
    Number.isFinite(Number(canonical.version)) ? Number(canonical.version) : 1,
    Number.isFinite(Number(source.version)) ? Number(source.version) : 1,
  );
  if (canonical.version !== mergedVersion) {
    canonical.version = mergedVersion;
    changed = true;
  }

  // A removal recorded in ANOTHER store must not outrank a credential this one
  // already holds. A live row under that id can only be there because the
  // account was reconnected after the removal -- every deliberate reconnect
  // clears the tombstone as it writes the credential -- so the removal is
  // superseded, and carrying it forward would delete a login the operator can
  // see in the UI (#543). Canonical's OWN tombstones still govern its rows: a
  // credential coexisting with them is corrupt state, repaired below.
  const sourceTombstones = isPlainObject(source.externalCliRemoved) ? source.externalCliRemoved : undefined;
  const supersededTombstones = [];
  if (sourceTombstones) {
    const carriedTombstones: Record<string, any> = {};
    for (const [profileId, tombstone] of Object.entries(sourceTombstones)) {
      // The source store's own router account at this id outranks its tombstone (T-1206).
      if (isRouterAccountCredential(source.profiles[profileId])) {
        continue;
      }
      if (canonical.profiles[profileId]) {
        if (!Object.hasOwn(canonical.externalCliRemoved ?? {}, profileId)) {
          supersededTombstones.push(profileId);
        }
        continue;
      }
      carriedTombstones[profileId] = tombstone;
    }
    if (Object.keys(carriedTombstones).length > 0) {
      if (!isPlainObject(canonical.externalCliRemoved)) {
        canonical.externalCliRemoved = clone(carriedTombstones);
        changed = true;
      } else {
        const before = stableJson(canonical.externalCliRemoved);
        mergeObjectMissing(canonical.externalCliRemoved, carriedTombstones);
        changed ||= before !== stableJson(canonical.externalCliRemoved);
      }
    }
  }
  const tombstonedProfileIds = externalCliRemovedProfileIds(canonical);
  // A router account the source brings in is never removed by a tombstone either, unless canonical holds a
  // different (non-router) credential there, which the tombstone still governs (T-1206).
  for (const profileId of tombstonedProfileIds) {
    const incoming = source.profiles[profileId];
    const held = canonical.profiles[profileId];
    if (isRouterAccountCredential(incoming) && (held === undefined || isRouterAccountCredential(held))) {
      tombstonedProfileIds.delete(profileId);
    }
  }
  const tombstonedReferencesRemoved = removeTombstonedProfileReferences(canonical, tombstonedProfileIds);
  changed ||= tombstonedReferencesRemoved;

  for (const [profileId, sourceCredential] of Object.entries(source.profiles)) {
    if (tombstonedProfileIds.has(profileId)) {
      continue;
    }
    const canonicalCredential = canonical.profiles[profileId]; // secret-scan-ok: runtime data, not a literal
    if (!canonicalCredential) {
      canonical.profiles[profileId] = clone(sourceCredential);
      profileIdMap.set(profileId, profileId);
      changed = true;
      continue;
    }
    if (sameValue(canonicalCredential, sourceCredential)) {
      profileIdMap.set(profileId, profileId);
      continue;
    }

    const sourceIsNewer = credentialExpires(sourceCredential) > credentialExpires(canonicalCredential);
    if (sourceIsNewer) {
      const recoveredId = collisionProfileId(profileId, canonicalCredential, canonical.profiles);
      if (!canonical.profiles[recoveredId]) {
        canonical.profiles[recoveredId] = clone(canonicalCredential);
      }
      // Usage metadata belongs to the credential, not the stable profile id.
      // When a fresher OAuth credential takes that id, move the old
      // credential's cooldown/history with its recovered copy. Otherwise a
      // stale cooldown can disable the newly selected login.
      if (
        isPlainObject(canonical.usageStats) &&
        Object.prototype.hasOwnProperty.call(canonical.usageStats, profileId)
      ) {
        const displacedStats = canonical.usageStats[profileId];
        if (!Object.prototype.hasOwnProperty.call(canonical.usageStats, recoveredId)) {
          canonical.usageStats[recoveredId] = clone(displacedStats);
        } else if (isPlainObject(canonical.usageStats[recoveredId]) && isPlainObject(displacedStats)) {
          mergeObjectMissing(canonical.usageStats[recoveredId], displacedStats);
        }
        delete canonical.usageStats[profileId];
      }
      // Parsed account identity follows the credential too. Clear the stable
      // slot before source metadata is merged below so the newer login cannot
      // inherit the displaced login's email, plan, or account id.
      moveProfileMetadataEntry(canonical, "accounts", profileId, recoveredId);
      canonical.profiles[profileId] = clone(sourceCredential);
      profileIdMap.set(profileId, profileId);
      collisions.push({ profileId, recoveredId, selected: "source" });
    } else {
      const recoveredId = collisionProfileId(profileId, sourceCredential, canonical.profiles);
      if (!canonical.profiles[recoveredId]) {
        canonical.profiles[recoveredId] = clone(sourceCredential);
      }
      profileIdMap.set(profileId, recoveredId);
      collisions.push({ profileId, recoveredId, selected: "canonical" });
    }
    changed = true;
  }

  if (isPlainObject(source.order)) {
    if (!isPlainObject(canonical.order)) {
      canonical.order = {};
    }
    for (const [provider, sourceOrder] of Object.entries(source.order)) {
      if (!Array.isArray(sourceOrder)) {
        continue;
      }
      const targetOrder = Array.isArray(canonical.order[provider]) ? [...canonical.order[provider]] : [];
      for (const sourceProfileId of sourceOrder) {
        if (typeof sourceProfileId !== "string" || tombstonedProfileIds.has(sourceProfileId)) {
          continue;
        }
        appendUnique(targetOrder, profileIdMap.get(sourceProfileId) ?? sourceProfileId);
      }
      if (!sameValue(canonical.order[provider], targetOrder)) {
        canonical.order[provider] = targetOrder;
        changed = true;
      }
    }
  }

  for (const collision of collisions) {
    const credential = canonical.profiles[collision.recoveredId]; // secret-scan-ok: runtime data, not a literal
    const provider =
      isPlainObject(credential) && typeof credential.provider === "string"
        ? credential.provider
        : collision.profileId.split(":", 1)[0];
    if (!provider) {
      continue;
    }
    if (!isPlainObject(canonical.order)) {
      canonical.order = {};
    }
    const targetOrder = Array.isArray(canonical.order[provider]) ? [...canonical.order[provider]] : [];
    appendUnique(targetOrder, collision.profileId);
    appendUnique(targetOrder, collision.recoveredId);
    canonical.order[provider] = targetOrder;
  }

  if (isPlainObject(source.lastGood)) {
    if (!isPlainObject(canonical.lastGood)) {
      canonical.lastGood = {};
    }
    for (const [provider, sourceProfileId] of Object.entries(source.lastGood)) {
      if (
        typeof sourceProfileId !== "string" ||
        tombstonedProfileIds.has(sourceProfileId) ||
        provider in canonical.lastGood
      ) {
        continue;
      }
      canonical.lastGood[provider] = profileIdMap.get(sourceProfileId) ?? sourceProfileId;
      changed = true;
    }
  }

  if (isPlainObject(source.usageStats)) {
    if (!isPlainObject(canonical.usageStats)) {
      canonical.usageStats = {};
    }
    for (const [sourceProfileId, sourceStats] of Object.entries(source.usageStats)) {
      if (tombstonedProfileIds.has(sourceProfileId)) {
        continue;
      }
      const targetProfileId = profileIdMap.get(sourceProfileId) ?? sourceProfileId;
      if (!canonical.usageStats[targetProfileId]) {
        canonical.usageStats[targetProfileId] = clone(sourceStats);
        changed = true;
      } else if (isPlainObject(canonical.usageStats[targetProfileId]) && isPlainObject(sourceStats)) {
        const before = stableJson(canonical.usageStats[targetProfileId]);
        mergeObjectMissing(canonical.usageStats[targetProfileId], sourceStats);
        changed ||= before !== stableJson(canonical.usageStats[targetProfileId]);
      }
    }
  }

  if (isPlainObject(source.accounts)) {
    if (!isPlainObject(canonical.accounts)) {
      canonical.accounts = {};
      changed = true;
    }
    for (const [sourceProfileId, sourceAccount] of Object.entries(source.accounts)) {
      if (tombstonedProfileIds.has(sourceProfileId)) {
        continue;
      }
      const targetProfileId = profileIdMap.get(sourceProfileId) ?? sourceProfileId;
      const accountChanged = mergeProfileMetadataEntry(canonical.accounts, targetProfileId, sourceAccount);
      changed ||= accountChanged;
    }
  }

  for (const [key, value] of Object.entries(source)) {
    if (["version", "profiles", "order", "lastGood", "usageStats", "accounts", "externalCliRemoved"].includes(key)) {
      continue;
    }
    if (!(key in canonical)) {
      canonical[key] = clone(value);
      changed = true;
    } else if (isPlainObject(canonical[key]) && isPlainObject(value)) {
      const before = stableJson(canonical[key]);
      mergeObjectMissing(canonical[key], value);
      changed ||= before !== stableJson(canonical[key]);
    }
  }

  // Source metadata must not recreate a reference after either store supplied
  // an authoritative removal tombstone.
  removeTombstonedProfileReferences(canonical, tombstonedProfileIds);
  changed = !sameValue(canonical, canonicalInput);

  return { store: canonical, changed, collisions, supersededTombstones };
}

export function writeJsonFileAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  let fd;
  try {
    fd = fs.openSync(tempPath, "wx", 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tempPath, filePath);
    fs.chmodSync(filePath, 0o600);
    try {
      const dirFd = fs.openSync(path.dirname(filePath), "r");
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Directory fsync is not available on every platform. The file itself is durable.
    }
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {}
  }
}

/** Ensure the canonical path is a validated regular file, never a symlink. */
export function normaliseCanonicalAuthProfileStore(canonicalPath: string): {
  status: "created" | "materialised" | "validated";
} {
  const stat = lstatOrNull(canonicalPath);
  if (!stat) {
    writeJsonFileAtomic(canonicalPath, { version: 1, profiles: {} });
    return { status: "created" };
  }
  if (stat.isSymbolicLink()) {
    let store;
    try {
      store = readAuthStore(canonicalPath);
    } catch (error: any) {
      try {
        fs.realpathSync(canonicalPath);
      } catch {
        store = { version: 1, profiles: {} };
      }
      if (!store) {
        throw error;
      }
    }
    writeJsonFileAtomic(canonicalPath, store);
    return { status: "materialised" };
  }
  if (!stat.isFile()) {
    throw new Error(`${canonicalPath} is not a regular auth profile file`);
  }
  readAuthStore(canonicalPath);
  return { status: "validated" };
}

/** Reconcile keyed metadata once every candidate auth store has been merged. */
export function reconcileCanonicalAuthProfileStore(canonicalPath: string): { status: "unchanged" | "reconciled" } {
  const canonical = readAuthStore(canonicalPath);
  const reconciled = reconcileAuthProfileStoreMetadata(canonical);
  if (!reconciled.changed) {
    return { status: "unchanged" };
  }

  writeJsonFileAtomic(canonicalPath, reconciled.store);
  const verified = readAuthStore(canonicalPath);
  if (!sameValue(verified, reconciled.store)) {
    throw new Error(`canonical auth store verification failed for ${canonicalPath}`);
  }
  return { status: "reconciled" };
}

function lstatOrNull(filePath: any) {
  try {
    return fs.lstatSync(filePath);
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function pathsResolveTogether(left: any, right: any) {
  try {
    return fs.realpathSync(left) === fs.realpathSync(right);
  } catch {
    return false;
  }
}

function replaceWithSymlink(linkPath: any, targetPath: any) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true, mode: 0o700 });
  const nonce = `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const stagedLink = path.join(path.dirname(linkPath), `.${path.basename(linkPath)}.${nonce}.link`);
  const backupPath = path.join(path.dirname(linkPath), `.${path.basename(linkPath)}.${nonce}.backup`);
  const existing = lstatOrNull(linkPath);
  let backedUp = false;
  let installed = false;
  try {
    fs.symlinkSync(path.resolve(targetPath), stagedLink);
    if (existing) {
      fs.renameSync(linkPath, backupPath);
      backedUp = true;
    }
    fs.renameSync(stagedLink, linkPath);
    installed = true;
    if (!pathsResolveTogether(linkPath, targetPath)) {
      throw new Error(`symlink verification failed for ${linkPath}`);
    }
    if (backedUp) {
      fs.rmSync(backupPath, { recursive: true, force: true });
    }
  } catch (error: any) {
    try {
      fs.rmSync(stagedLink, { force: true });
    } catch {}
    if (installed) {
      try {
        fs.rmSync(linkPath, { recursive: true, force: true });
      } catch {}
    }
    if (backedUp) {
      try {
        fs.renameSync(backupPath, linkPath);
      } catch {}
    }
    throw error;
  }
}

/** Replace an already-reconciled path with a verified symlink, with rollback. */
export function replacePathWithSymlink(linkPath: string, targetPath: string): void {
  replaceWithSymlink(linkPath, targetPath);
}

/** Merge one auth file into the canonical store, verify it, then symlink it. */
export function centraliseAuthProfileFile(
  sourcePath: string,
  canonicalPath: string,
): {
  status: "canonical" | "already-linked" | "linked" | "relinked" | "merged-and-linked";
  collisions: AuthStoreMigrationCollision[];
  supersededTombstones: string[];
} {
  if (path.resolve(sourcePath) === path.resolve(canonicalPath)) {
    return { status: "canonical", collisions: [], supersededTombstones: [] };
  }
  const sourceStat = lstatOrNull(sourcePath);
  if (sourceStat?.isSymbolicLink() && pathsResolveTogether(sourcePath, canonicalPath)) {
    return { status: "already-linked", collisions: [], supersededTombstones: [] };
  }

  const canonical = readAuthStore(canonicalPath);
  if (!sourceStat) {
    replaceWithSymlink(sourcePath, canonicalPath);
    return { status: "linked", collisions: [], supersededTombstones: [] };
  }
  if (!sourceStat.isFile() && !sourceStat.isSymbolicLink()) {
    throw new Error(`${sourcePath} is not a regular auth profile file`);
  }

  // A symlink to another readable store can contain the only copy of a login.
  // Treat it as a source, merge it, then replace the link. An unreadable or
  // broken link throws and remains untouched.
  const source = readAuthStore(sourcePath);
  const merged = mergeAuthProfileStores(canonical, source);
  if (merged.changed) {
    writeJsonFileAtomic(canonicalPath, merged.store);
    const verified = readAuthStore(canonicalPath);
    if (!sameValue(verified, merged.store)) {
      throw new Error(`canonical auth store verification failed for ${canonicalPath}`);
    }
  }
  replaceWithSymlink(sourcePath, canonicalPath);
  return {
    status: merged.changed ? "merged-and-linked" : sourceStat.isSymbolicLink() ? "relinked" : "linked",
    collisions: merged.collisions,
    supersededTombstones: merged.supersededTombstones,
  };
}

function scanDirectoryMerge(sourceRoot: any, targetRoot: any, relativePath: any, operations: any) {
  const sourceDir = path.join(sourceRoot, relativePath);
  const targetDir = path.join(targetRoot, relativePath);
  const targetStat = lstatOrNull(targetDir);
  if (targetStat && !targetStat.isDirectory()) {
    throw new Error(`durable CLI path collision at ${targetDir}`);
  }
  if (!targetStat) {
    operations.directories.push({ source: sourceDir, target: targetDir });
  }

  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const relative = path.join(relativePath, entry.name);
    const sourcePath = path.join(sourceRoot, relative);
    const targetPath = path.join(targetRoot, relative);
    if (entry.isSymbolicLink()) {
      throw new Error(`durable CLI migration keeps ${sourceRoot}: symlink entry ${relative} needs review`);
    }
    if (entry.isDirectory()) {
      scanDirectoryMerge(sourceRoot, targetRoot, relative, operations);
      continue;
    }
    if (!entry.isFile()) {
      throw new Error(`durable CLI migration keeps ${sourceRoot}: unsupported entry ${relative}`);
    }
    const targetEntry = lstatOrNull(targetPath);
    if (!targetEntry) {
      operations.files.push({ source: sourcePath, target: targetPath });
      continue;
    }
    if (!targetEntry.isFile()) {
      throw new Error(`durable CLI path collision at ${targetPath}`);
    }
    if (!filesEqualByChunks(sourcePath, targetPath)) {
      throw new Error(`durable CLI file collision at ${targetPath}`);
    }
  }
}

function applyDirectoryMerge(operations: any) {
  for (const operation of operations.directories.toSorted((a: any, b: any) => a.target.length - b.target.length)) {
    fs.mkdirSync(operation.target, {
      recursive: true,
      mode: fs.statSync(operation.source).mode & 0o777,
    });
  }
  for (const operation of operations.files) {
    copyRegularFileAtomicMissingOnly(operation.source, operation.target, fs.statSync(operation.source));
    if (!filesEqualByChunks(operation.source, operation.target)) {
      throw new Error(`durable CLI copy verification failed at ${operation.target}`);
    }
  }
}

/**
 * Merge a real CLI home into its durable target. Any collision leaves the
 * source directory in place; replacement occurs only after every file verifies.
 */
export function migrateDirectoryToSymlink(
  sourcePath: string,
  targetPath: string,
): {
  status: "absent" | "already-linked" | "linked" | "relinked" | "merged-and-linked";
  copiedFiles?: number;
} {
  const sourceStat = lstatOrNull(sourcePath);
  const targetStat = lstatOrNull(targetPath);
  if (!sourceStat && !targetStat) {
    return { status: "absent" };
  }
  if (sourceStat?.isSymbolicLink() && pathsResolveTogether(sourcePath, targetPath)) {
    return { status: "already-linked" };
  }

  if (sourceStat?.isSymbolicLink()) {
    let resolvedSource;
    try {
      resolvedSource = fs.realpathSync(sourcePath);
    } catch {
      if (!targetStat) {
        throw new Error(`broken CLI home symlink ${sourcePath} has no durable target`);
      }
    }
    if (resolvedSource) {
      const resolvedStat = fs.statSync(resolvedSource);
      if (!resolvedStat.isDirectory()) {
        throw new Error(`${sourcePath} does not resolve to a directory`);
      }
      fs.mkdirSync(targetPath, { recursive: true, mode: 0o700 });
      const operations = { directories: [], files: [] };
      scanDirectoryMerge(resolvedSource, targetPath, "", operations);
      applyDirectoryMerge(operations);
    }
    replaceWithSymlink(sourcePath, targetPath);
    return { status: "relinked" };
  }

  if (!sourceStat) {
    if (!targetStat?.isDirectory()) {
      throw new Error(`${targetPath} is not a durable CLI directory`);
    }
    replaceWithSymlink(sourcePath, targetPath);
    return { status: "linked" };
  }
  if (!sourceStat.isDirectory()) {
    throw new Error(`${sourcePath} is not a CLI home directory`);
  }

  fs.mkdirSync(targetPath, { recursive: true, mode: 0o700 });
  const operations = { directories: [], files: [] };
  scanDirectoryMerge(sourcePath, targetPath, "", operations);
  applyDirectoryMerge(operations);
  replaceWithSymlink(sourcePath, targetPath);
  return { status: "merged-and-linked", copiedFiles: operations.files.length };
}

function newRecoveryStats() {
  return { recovered: 0, retained: 0, skippedLinks: 0, failed: 0 };
}

function addRecoveryStats(total: any, next: any) {
  total.recovered += next.recovered;
  total.retained += next.retained;
  total.skippedLinks += next.skippedLinks;
  total.failed += next.failed;
}

function filesEqualByChunks(left: any, right: any) {
  const leftStat = fs.statSync(left);
  const rightStat = fs.statSync(right);
  if (leftStat.size !== rightStat.size) {
    return false;
  }
  const leftFd = fs.openSync(left, "r");
  const rightFd = fs.openSync(right, "r");
  const leftBuffer = Buffer.allocUnsafe(64 * 1024);
  const rightBuffer = Buffer.allocUnsafe(64 * 1024);
  try {
    let position = 0;
    while (position < leftStat.size) {
      const length = Math.min(leftBuffer.length, leftStat.size - position);
      const leftRead = fs.readSync(leftFd, leftBuffer, 0, length, position);
      const rightRead = fs.readSync(rightFd, rightBuffer, 0, length, position);
      if (leftRead !== rightRead || !leftBuffer.subarray(0, leftRead).equals(rightBuffer.subarray(0, rightRead))) {
        return false;
      }
      if (leftRead === 0) {
        break;
      }
      position += leftRead;
    }
    return position === leftStat.size;
  } finally {
    fs.closeSync(leftFd);
    fs.closeSync(rightFd);
  }
}

function fsyncFile(filePath: any) {
  const fd = fs.openSync(filePath, "r");
  try {
    try {
      fs.fsyncSync(fd);
    } catch (error: any) {
      // Windows does not permit fsync on the read-only descriptor used here.
      // Production publication is Linux-only and must fail closed if fsync
      // cannot establish durability.
      if (process.platform !== "win32" || error?.code !== "EPERM") {
        throw error;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

function fsyncDirectory(directoryPath: any) {
  try {
    const fd = fs.openSync(directoryPath, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Directory fsync is unavailable on some platforms. The copied file was
    // still fsynced before publication.
  }
}

/**
 * Publish a verified copy without ever exposing a partial target or replacing
 * an entry that appeared concurrently. The hard link is an atomic no-clobber
 * publication because the temporary file lives in the target directory.
 */
function copyRegularFileAtomicMissingOnly(source: any, target: any, sourceStat: any) {
  const targetDirectory = path.dirname(target);
  fs.mkdirSync(targetDirectory, { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    targetDirectory,
    `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.recovery`,
  );
  let published = false;
  try {
    fs.copyFileSync(source, tempPath, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(tempPath, sourceStat.mode & 0o777);
    if (!filesEqualByChunks(source, tempPath)) {
      throw new Error("copy verification failed");
    }
    fsyncFile(tempPath);
    fs.linkSync(tempPath, target);
    published = true;
    if (!filesEqualByChunks(source, target)) {
      throw new Error("published copy verification failed");
    }
    fsyncDirectory(targetDirectory);
    return "recovered";
  } catch (error: any) {
    if (error?.code === "EEXIST" && !published) {
      return "retained";
    }
    if (published) {
      // Publication is the commit point. A later verify/fsync failure cannot
      // safely roll the pathname back: an uncooperative writer may already
      // have replaced it, and check-then-unlink would delete that winner.
      // Retain whichever complete inode is published and report the durable
      // side effect so callers can fail without attempting destructive retry.
      const publishedError: any = new Error(
        "Missing-only file publication completed but durability verification failed.",
        { cause: error },
      );
      publishedError.published = true;
      if (error?.code) {
        publishedError.code = error.code;
      }
      throw publishedError;
    }
    throw error;
  } finally {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {}
  }
}

/** Copy one regular file with verified, durable, no-clobber publication. */
export function copyFileAtomicMissingOnly(source: string, target: string): "recovered" | "retained" {
  const sourceStat = fs.lstatSync(source);
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
    throw new Error(`${source} is not a regular file`);
  }
  return copyRegularFileAtomicMissingOnly(source, target, sourceStat);
}

function recoverMissingFile(source: any, target: any, stats: any) {
  let sourceStat;
  try {
    sourceStat = fs.lstatSync(source);
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      stats.failed += 1;
    }
    return;
  }
  if (sourceStat.isSymbolicLink()) {
    stats.skippedLinks += 1;
    return;
  }
  if (!sourceStat.isFile()) {
    return;
  }
  let targetStat;
  try {
    targetStat = lstatOrNull(target);
  } catch {
    stats.failed += 1;
    return;
  }
  if (targetStat) {
    stats.retained += 1;
    return;
  }

  try {
    const status = copyRegularFileAtomicMissingOnly(source, target, sourceStat);
    stats[status] += 1;
  } catch {
    stats.failed += 1;
  }
}

function recoverMissingTree(source: any, target: any, stats: any) {
  let sourceStat;
  try {
    sourceStat = fs.lstatSync(source);
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      stats.failed += 1;
    }
    return;
  }
  if (sourceStat.isSymbolicLink()) {
    stats.skippedLinks += 1;
    return;
  }
  if (!sourceStat.isDirectory()) {
    return;
  }

  let targetStat;
  try {
    targetStat = lstatOrNull(target);
  } catch {
    stats.failed += 1;
    return;
  }
  if (targetStat?.isSymbolicLink()) {
    stats.skippedLinks += 1;
    return;
  }
  if (targetStat && !targetStat.isDirectory()) {
    stats.failed += 1;
    return;
  }
  if (!targetStat) {
    try {
      fs.mkdirSync(target, { recursive: true, mode: sourceStat.mode & 0o777 });
      fs.chmodSync(target, sourceStat.mode & 0o777);
    } catch {
      stats.failed += 1;
      return;
    }
  }

  let entries;
  try {
    entries = fs.readdirSync(source, { withFileTypes: true });
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      stats.failed += 1;
    }
    return;
  }
  for (const entry of entries) {
    const sourcePath = path.join(source, entry.name);
    const targetPath = path.join(target, entry.name);
    if (entry.isSymbolicLink()) {
      stats.skippedLinks += 1;
    } else if (entry.isDirectory()) {
      recoverMissingTree(sourcePath, targetPath, stats);
    } else if (entry.isFile()) {
      recoverMissingFile(sourcePath, targetPath, stats);
    }
  }
}

function inspectSqliteFamily(basePath: any, stats: any, source: any) {
  const members = [];
  for (const suffix of ["", "-wal", "-shm"]) {
    const memberPath = `${basePath}${suffix}`;
    try {
      const stat = fs.lstatSync(memberPath);
      if (source && stat.isSymbolicLink()) {
        stats.skippedLinks += 1;
        return { safe: false, members: [] };
      }
      if (source && !stat.isFile()) {
        stats.failed += 1;
        return { safe: false, members: [] };
      }
      members.push({ path: memberPath, suffix, stat });
    } catch (error: any) {
      if (error?.code !== "ENOENT") {
        stats.failed += 1;
        return { safe: false, members: [] };
      }
    }
  }
  return { safe: true, members };
}

/**
 * Recover only a closed, base-only SQLite database. A WAL/SHM family cannot be
 * published atomically at three paths, so preserving the source is safer than
 * exposing a partial database after a process or machine failure.
 */
function recoverMissingSqliteFamily(source: any, target: any, stats: any) {
  const sourceFamily = inspectSqliteFamily(source, stats, true);
  if (!sourceFamily.safe || sourceFamily.members.length === 0) {
    return;
  }
  if (!sourceFamily.members.some((member) => member.suffix === "")) {
    // Orphaned sidecars are not a recoverable database.
    stats.failed += 1;
    return;
  }
  const targetFamily = inspectSqliteFamily(target, stats, false);
  if (!targetFamily.safe) {
    return;
  }
  if (targetFamily.members.length > 0) {
    // Never combine members from two database generations.
    stats.retained += sourceFamily.members.length;
    return;
  }
  if (sourceFamily.members.some((member) => member.suffix !== "")) {
    stats.failed += sourceFamily.members.length;
    return;
  }
  recoverMissingFile(source, target, stats);
}

/**
 * Copy missing regular files from historical paths without overwriting targets
 * or following symlinks. Every source remains in place. Errors are counted and
 * do not stop later entries, allowing callers to implement a fail-open one-time
 * sweep and write their completion marker after the attempt.
 */
export function recoverMissingFilesystemEntries(entries: FilesystemRecoveryEntry[]): {
  total: FilesystemRecoveryStats;
  labels: Record<string, FilesystemRecoveryStats>;
} {
  const total = newRecoveryStats();
  const labels: Record<string, any> = {};
  for (const entry of entries) {
    const stats = labels[entry.label] ?? newRecoveryStats();
    labels[entry.label] = stats;
    if (entry.kind === "tree") {
      recoverMissingTree(entry.source, entry.target, stats);
    } else if (entry.kind === "sqlite") {
      recoverMissingSqliteFamily(entry.source, entry.target, stats);
    } else {
      recoverMissingFile(entry.source, entry.target, stats);
    }
  }
  for (const stats of Object.values(labels)) {
    addRecoveryStats(total, stats);
  }
  return { total, labels };
}

/** Run a marker-gated recovery exactly once and attempt the marker even when files fail. */
export function runOneTimeFilesystemRecovery({
  markerPath,
  entries,
  preflightFailures = [],
  completedAt = new Date().toISOString(),
}: {
  markerPath: string;
  entries: FilesystemRecoveryEntry[];
  preflightFailures?: string[];
  completedAt?: string;
}):
  | { status: "already-complete" }
  | {
      status: "completed";
      markerWritten: boolean;
      total: FilesystemRecoveryStats;
      labels: Record<string, FilesystemRecoveryStats>;
    } {
  if (fs.existsSync(markerPath)) {
    return { status: "already-complete" };
  }

  let result;
  try {
    result = recoverMissingFilesystemEntries(entries);
  } catch {
    result = {
      total: { recovered: 0, retained: 0, skippedLinks: 0, failed: 1 },
      labels: { sweep: { recovered: 0, retained: 0, skippedLinks: 0, failed: 1 } },
    };
  }
  for (const label of preflightFailures) {
    const stats = result.labels[label] ?? newRecoveryStats();
    stats.failed += 1;
    result.labels[label] = stats;
    result.total.failed += 1;
  }

  let markerWritten = false;
  try {
    writeJsonFileAtomic(markerPath, { completedAt, ...result.total });
    markerWritten = true;
  } catch {
    // Recovery is fail-open. The caller reports the marker failure and continues.
  }
  return { status: "completed", markerWritten, ...result };
}
