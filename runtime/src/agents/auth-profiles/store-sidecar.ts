import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { credentialAccountIdentity, provenDifferentAccount } from "../../canon/profile-identity.js";
import { saveJsonFileAtomic, saveJsonFileAtomicAsync } from "../../infra/json-file.js";
import { ACCOUNT_PLACES_PER_KIND_MIGRATION_ID } from "../../migrations/account-places-per-kind-id.js";
import { playerOneMigrationMarkerKey } from "../../migrations/marker-key.js";
import { getPlayerOneDb, resolvePlayerOneDbPath } from "../../player-one-db/database.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { isNonSecretApiKeyMarker } from "../model-auth-markers.js";
import {
  AUTH_PROFILE_SIDECAR_FILENAME,
  AUTH_STORE_ARC_FORMAT,
  CLAUDE_CLI_PROFILE_ID,
  CODEX_CLI_PROFILE_ID,
  log,
} from "./constants.js";
import { machineSignInIdMatches, parseMachineSignInCredential } from "./machine-sign-in-credential.js";
import type { AuthProfileStore, MachineSignInCredential, RemovedProfileTombstone } from "./types.js";

/** Top-level auth-store keys the runtime owns and rewrites on save. */
export const GATEWAY_STORE_KEYS = new Set([
  "version",
  "arcFormat",
  "profiles",
  "order",
  "lastGood",
  "usageStats",
  "operatorDisabled",
  "accountPlace",
  "accountKindPlaces",
  "accountYes",
  "accountYesSince",
  "agentUse",
  "arcUse",
  "unattendedUse",
  "othersUse",
  "accountUseSince",
  "ownerBilling",
]);

/** Keys that legacy fixed-payload writers keep (or the stamp itself), excluded from the sidecar sections map. */
const LEGACY_FIXED_PAYLOAD_AND_STAMP_KEYS = new Set([
  "version",
  "arcFormat",
  "profiles",
  "order",
  "lastGood",
  "usageStats",
]);

/**
 * Top-level Arc sections preserved in the non-secret sidecar (`auth-profiles.arc.json`).
 * Derived from `GATEWAY_STORE_KEYS` so new Arc sections are covered automatically,
 * plus `externalCliRemoved` (which rides foreign keys for plugin sharing).
 */
export const ARC_SIDECAR_SECTION_KEYS: readonly string[] = [
  ...[...GATEWAY_STORE_KEYS].filter((key) => !LEGACY_FIXED_PAYLOAD_AND_STAMP_KEYS.has(key)),
  "externalCliRemoved",
];

/** Old-CLI external credential profile IDs that legacy CLIs inject when stripping the store. */
export const OLD_CLI_INJECTED_PROFILE_IDS: ReadonlySet<string> = new Set([CLAUDE_CLI_PROFILE_ID, CODEX_CLI_PROFILE_ID]);

export const AUTH_SIDECAR_VERSION = 1;

export type AuthStoreSidecar = {
  version: 1;
  savedAt: number;
  sections: Record<string, unknown>;
  machineProfiles: Record<string, MachineSignInCredential>;
  /**
   * Subset of `OLD_CLI_INJECTED_PROFILE_IDS` already present before a strip
   * (profile IDs only, never secrets), so a heal never drops a pre-existing entry.
   */
  legacyCliProfileIds?: string[];
};

export type StoreHealRestoredCounts = {
  machineSignIns: number;
  agentUse: boolean;
  accountUse: boolean;
  placesAndYeses: boolean;
  operatorDisabled: boolean;
  externalCliRemoved: boolean;
  ownerBilling: boolean;
  droppedOldCliCount: number;
  droppedTombstonedCount: number;
};

export type StoreHealEvent =
  | {
      kind: "restored";
      sidecarSavedAt: number;
      /** Pre-heal mtimeMs of `auth-profiles.json` (when the legacy writer saved it), if readable. */
      rewrittenAt?: number;
      healedAt: number;
      restored: StoreHealRestoredCounts;
    }
  | {
      kind: "stripped_no_sidecar";
      detectedAt: number;
      signature: string;
      droppedChatBillingStamps: number;
    };

export type StoreHealResult = {
  healed: boolean;
  event?: StoreHealEvent;
};

export type StrippedStoreGuardContext = {
  hasSidecar: boolean;
  hasPlacesMigrationMarker: boolean;
};

type StoreHealEventListener = (event: StoreHealEvent) => void;

const STORE_HEAL_EVENTS_KEY = Symbol.for("player-one.auth-profiles.store-heal-events");

type StoreHealEventHolder = {
  events: StoreHealEvent[];
  listeners: Set<StoreHealEventListener>;
  reportedReadOnlySidecarTimes: Set<number>;
  /** `savedAt` of every sidecar a heal has read: the next save rewrites it even when its sections match. */
  healedFromSidecarTimes?: Set<number>;
};

const eventHolder = resolveGlobalSingleton<StoreHealEventHolder>(STORE_HEAL_EVENTS_KEY, () => ({
  events: [],
  listeners: new Set(),
  reportedReadOnlySidecarTimes: new Set(),
  healedFromSidecarTimes: new Set(),
}));

/**
 * A heal read this sidecar. Its next save writes a fresh one, so a later strip
 * carries a new `savedAt`: the store-strip alert deduplicates on that stamp.
 */
function noteSidecarHealedFrom(savedAt: number): void {
  (eventHolder.healedFromSidecarTimes ??= new Set()).add(savedAt);
}

function sidecarWithoutStamp(sidecar: Record<string, unknown>): string {
  const copy: Record<string, unknown> = { ...sidecar };
  delete copy.savedAt;
  return JSON.stringify(copy);
}

/**
 * True when the sidecar on disk already holds exactly what `next` would write
 * (its `savedAt` aside). Turn-end saves change only `lastGood` and `usageStats`,
 * which the sidecar does not hold, so they skip the second atomic write.
 */
function sidecarTextMatches(text: string, next: AuthStoreSidecar): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (!isPlainRecord(parsed) || typeof parsed.savedAt !== "number") {
    return false;
  }
  if (eventHolder.healedFromSidecarTimes?.has(parsed.savedAt)) {
    return false;
  }
  return sidecarWithoutStamp(parsed) === sidecarWithoutStamp(next);
}

/** Record a completed heal (or no-sidecar detection) after disk persistence succeeds. */
export function recordStoreHealEvent(event: StoreHealEvent): void {
  eventHolder.events.push(event);
  for (const listener of eventHolder.listeners) {
    try {
      listener(event);
    } catch {
      // Never let an alert observer break an auth-store save.
    }
  }
}

/** Subscribe to store heal events emitted after successful saves. Returns an unsubscribe function. */
export function onStoreHealEvent(listener: StoreHealEventListener): () => void {
  eventHolder.listeners.add(listener);
  return () => {
    eventHolder.listeners.delete(listener);
  };
}

/** Events recorded in this process so far (used by boot jobs that flush alerts once the operator bell is up). */
export function getRecordedStoreHealEventsThisBoot(): readonly StoreHealEvent[] {
  return [...eventHolder.events];
}

/** Clear recorded events and read-only throttle state (tests). */
export function resetStoreHealEventsForTests(): void {
  eventHolder.events.length = 0;
  eventHolder.listeners.clear();
  eventHolder.reportedReadOnlySidecarTimes.clear();
  eventHolder.healedFromSidecarTimes?.clear();
}

/** Record once per sidecar timestamp that a read-only load observed a stripped store. */
export function noteReadOnlyStripDetected(sidecarSavedAt: number): boolean {
  if (eventHolder.reportedReadOnlySidecarTimes.has(sidecarSavedAt)) {
    return false;
  }
  eventHolder.reportedReadOnlySidecarTimes.add(sidecarSavedAt);
  return true;
}

/** Parse a stored `arcFormat` stamp, returning undefined when absent or malformed. */
export function coerceArcFormat(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : undefined;
}

/**
 * Resolve the sidecar path beside the auth store's real canonical file,
 * never beside a per-agent symlink.
 */
export function resolveAuthStoreSidecarPath(authPath: string): string {
  let realDir: string;
  try {
    realDir = path.dirname(fs.realpathSync(authPath));
  } catch {
    const dir = path.dirname(authPath);
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      realDir = path.resolve(dir);
    }
  }
  return path.join(realDir, AUTH_PROFILE_SIDECAR_FILENAME);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Build the non-secret sidecar snapshot for an auth store.
 * Copies only Arc's non-secret top-level sections and validated `type: "machine"`
 * profiles (which hold no secrets by design).
 */
export function buildAuthStoreSidecar(store: AuthProfileStore, now: number = Date.now()): AuthStoreSidecar {
  const sections: Record<string, unknown> = {};
  const record = store as Record<string, unknown>;
  for (const key of ARC_SIDECAR_SECTION_KEYS) {
    const value = record[key];
    if (value !== undefined) {
      sections[key] = structuredClone(value);
    }
  }

  const machineProfiles: Record<string, MachineSignInCredential> = {};
  const legacyCliProfileIds: string[] = [];
  for (const [profileId, credential] of Object.entries(store.profiles ?? {})) {
    if (OLD_CLI_INJECTED_PROFILE_IDS.has(profileId)) {
      legacyCliProfileIds.push(profileId);
    }
    if (credential?.type !== "machine") {
      continue;
    }
    const parsed = parseMachineSignInCredential(credential as Record<string, unknown>);
    if (parsed && machineSignInIdMatches(profileId, parsed)) {
      machineProfiles[profileId] = parsed;
    }
  }

  return {
    version: AUTH_SIDECAR_VERSION,
    savedAt: now,
    sections,
    machineProfiles,
    ...(legacyCliProfileIds.length > 0 ? { legacyCliProfileIds } : {}),
  };
}

/** Read and validate the sidecar beside `authPath`. Returns null if absent or malformed. */
export function readAuthStoreSidecar(authPath: string): AuthStoreSidecar | null {
  const sidecarPath = resolveAuthStoreSidecarPath(authPath);
  let text: string;
  try {
    text = fs.readFileSync(sidecarPath, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) {
    return null;
  }
  if (parsed.version !== AUTH_SIDECAR_VERSION) {
    return null;
  }
  if (typeof parsed.savedAt !== "number" || !Number.isFinite(parsed.savedAt)) {
    return null;
  }
  if (!isPlainRecord(parsed.sections) || !isPlainRecord(parsed.machineProfiles)) {
    return null;
  }

  const allowedSections = new Set(ARC_SIDECAR_SECTION_KEYS);
  const sections: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed.sections)) {
    if (allowedSections.has(key) && value !== undefined) {
      sections[key] = structuredClone(value);
    }
  }

  const machineProfiles: Record<string, MachineSignInCredential> = {};
  for (const [profileId, rawCred] of Object.entries(parsed.machineProfiles)) {
    if (!isPlainRecord(rawCred) || rawCred.type !== "machine") {
      continue;
    }
    const validated = parseMachineSignInCredential(rawCred);
    if (validated && machineSignInIdMatches(profileId, validated)) {
      machineProfiles[profileId] = validated;
    }
  }

  const legacyCliProfileIds = Array.isArray(parsed.legacyCliProfileIds)
    ? parsed.legacyCliProfileIds.filter(
        (id): id is string => typeof id === "string" && OLD_CLI_INJECTED_PROFILE_IDS.has(id),
      )
    : undefined;

  return {
    version: AUTH_SIDECAR_VERSION,
    savedAt: parsed.savedAt,
    sections,
    machineProfiles,
    ...(legacyCliProfileIds && legacyCliProfileIds.length > 0 ? { legacyCliProfileIds } : {}),
  };
}

/** True when a valid sidecar exists beside `authPath`. */
export function hasAuthStoreSidecar(authPath: string): boolean {
  return readAuthStoreSidecar(authPath) !== null;
}

export type WriteSidecarSyncFn = (sidecarPath: string, data: AuthStoreSidecar) => void;
export type WriteSidecarAsyncFn = (sidecarPath: string, data: AuthStoreSidecar) => Promise<void>;

/**
 * Shared synchronous stamp + atomic store save + atomic sidecar save.
 * If writing the sidecar fails, removes any stale sidecar on disk so an
 * outdated snapshot can never resurrect later cleared settings.
 * Used by `saveAuthProfileStore`.
 */
export function writeAuthStoreWithSidecarSync(
  authPath: string,
  payload: AuthProfileStore,
  now: number = Date.now(),
  writeSidecar: WriteSidecarSyncFn = saveJsonFileAtomic,
): AuthProfileStore {
  const stamped: AuthProfileStore = { ...payload, arcFormat: AUTH_STORE_ARC_FORMAT };
  saveJsonFileAtomic(authPath, stamped);
  // The store is saved: nothing in the sidecar step may fail the save or what follows it.
  let sidecarPath: string | undefined;
  try {
    sidecarPath = resolveAuthStoreSidecarPath(authPath);
    const next = buildAuthStoreSidecar(stamped, now);
    let current: string | undefined;
    try {
      current = fs.readFileSync(sidecarPath, "utf8");
    } catch {
      current = undefined;
    }
    if (current === undefined || !sidecarTextMatches(current, next)) {
      writeSidecar(sidecarPath, next);
    }
  } catch (err) {
    log.warn("failed to write auth store sidecar; removing stale sidecar", {
      error: err instanceof Error ? err.message : String(err),
    });
    try {
      if (sidecarPath) {
        fs.rmSync(sidecarPath, { force: true });
      }
    } catch {
      // Best-effort stale sidecar cleanup.
    }
  }
  return stamped;
}

/**
 * Shared async stamp + atomic store save + atomic sidecar save.
 * If writing the sidecar fails, removes any stale sidecar on disk so an
 * outdated snapshot can never resurrect later cleared settings.
 * Used by both `saveAuthProfileStoreAsync` and `upsertAuthProfileWithLock`.
 */
export async function writeAuthStoreWithSidecarAsync(
  authPath: string,
  payload: AuthProfileStore,
  now: number = Date.now(),
  writeSidecar: WriteSidecarAsyncFn = saveJsonFileAtomicAsync,
): Promise<AuthProfileStore> {
  const stamped: AuthProfileStore = { ...payload, arcFormat: AUTH_STORE_ARC_FORMAT };
  await saveJsonFileAtomicAsync(authPath, stamped);
  // The store is saved: nothing in the sidecar step may fail the save or what follows it.
  let sidecarPath: string | undefined;
  try {
    sidecarPath = resolveAuthStoreSidecarPath(authPath);
    const next = buildAuthStoreSidecar(stamped, now);
    let current: string | undefined;
    try {
      current = await fsPromises.readFile(sidecarPath, "utf8");
    } catch {
      current = undefined;
    }
    if (current === undefined || !sidecarTextMatches(current, next)) {
      await writeSidecar(sidecarPath, next);
    }
  } catch (err) {
    log.warn("failed to write auth store sidecar; removing stale sidecar", {
      error: err instanceof Error ? err.message : String(err),
    });
    try {
      if (sidecarPath) {
        await fsPromises.rm(sidecarPath, { force: true });
      }
    } catch {
      // Best-effort stale sidecar cleanup.
    }
  }
  return stamped;
}

function restoreSectionConservatively(
  storeRecord: Record<string, unknown>,
  key: string,
  sidecarValue: unknown,
): boolean {
  const current = storeRecord[key];
  if (current === undefined) {
    storeRecord[key] = structuredClone(sidecarValue);
    return true;
  }
  if (isPlainRecord(current) && isPlainRecord(sidecarValue)) {
    let added = false;
    for (const [entryKey, entryValue] of Object.entries(sidecarValue)) {
      if (!(entryKey in current) && entryValue !== undefined) {
        current[entryKey] = structuredClone(entryValue);
        added = true;
      }
    }
    return added;
  }
  // Never overwrite a value the store already holds.
  return false;
}

function isTombstoneRecord(value: unknown): value is RemovedProfileTombstone {
  return isPlainRecord(value) && typeof value.removedAt === "number" && Number.isFinite(value.removedAt);
}

/**
 * Conservatively heal a stripped auth store (lacking `arcFormat`) from its sidecar.
 *
 * Rules:
 * - Only runs when `store.arcFormat === undefined`.
 * - Restores only Arc sections / per-profile section entries and `type: "machine"`
 *   profiles that the store lacks; never overwrites a value the store already has.
 * - Preserves credentials currently in the file (including tokens refreshed by
 *   an older CLI), dropping only:
 *     1. profiles matching a restored `externalCliRemoved` tombstone (same account);
 *     2. old-CLI external IDs (`anthropic:claude-cli`, `openai-codex:codex-cli`)
 *        that were NOT present in the store before the strip.
 */
export function healStrippedStoreFromSidecar(
  store: AuthProfileStore,
  sidecar: AuthStoreSidecar,
  now: number = Date.now(),
  rewrittenAt?: number,
): StoreHealResult {
  noteSidecarHealedFrom(sidecar.savedAt);
  if (store.arcFormat !== undefined) {
    return { healed: false };
  }
  // Never put old settings or machine sign-ins back onto an empty/reset store.
  if (Object.keys(store.profiles ?? {}).length === 0) {
    return { healed: false };
  }

  const storeRecord = store as Record<string, unknown>;
  const restoredKeys = new Set<string>();
  for (const key of ARC_SIDECAR_SECTION_KEYS) {
    if (sidecar.sections[key] === undefined) {
      continue;
    }
    if (restoreSectionConservatively(storeRecord, key, sidecar.sections[key])) {
      restoredKeys.add(key);
    }
  }

  let restoredMachineSignIns = 0;
  for (const [profileId, machineCred] of Object.entries(sidecar.machineProfiles)) {
    if (!(profileId in store.profiles)) {
      store.profiles[profileId] = structuredClone(machineCred);
      restoredMachineSignIns += 1;
    }
  }

  let droppedTombstonedCount = 0;
  const tombstones = store.externalCliRemoved;
  if (isPlainRecord(tombstones)) {
    for (const [profileId, tombstone] of Object.entries(tombstones)) {
      if (!isTombstoneRecord(tombstone)) {
        continue;
      }
      const existing = store.profiles[profileId];
      // Tombstones are written only for OAuth rows, and only an OAuth row is a
      // CLI resurrection. A machine sign-in, API key or token on the slot stays.
      if (existing?.type !== "oauth") {
        continue;
      }
      const identity = credentialAccountIdentity(existing);
      if (!provenDifferentAccount(tombstone, identity)) {
        delete store.profiles[profileId];
        droppedTombstonedCount += 1;
      }
    }
  }

  let droppedOldCliCount = 0;
  const preExistingLegacyIds = new Set(sidecar.legacyCliProfileIds ?? []);
  for (const cliId of OLD_CLI_INJECTED_PROFILE_IDS) {
    if (cliId in store.profiles && !preExistingLegacyIds.has(cliId)) {
      delete store.profiles[cliId];
      droppedOldCliCount += 1;
    }
  }

  store.arcFormat = AUTH_STORE_ARC_FORMAT;

  const restored: StoreHealRestoredCounts = {
    machineSignIns: restoredMachineSignIns,
    agentUse: restoredKeys.has("agentUse"),
    accountUse:
      restoredKeys.has("arcUse") ||
      restoredKeys.has("unattendedUse") ||
      restoredKeys.has("othersUse") ||
      restoredKeys.has("accountUseSince"),
    placesAndYeses:
      restoredKeys.has("accountPlace") ||
      restoredKeys.has("accountKindPlaces") ||
      restoredKeys.has("accountYes") ||
      restoredKeys.has("accountYesSince"),
    operatorDisabled: restoredKeys.has("operatorDisabled"),
    externalCliRemoved: restoredKeys.has("externalCliRemoved"),
    ownerBilling: restoredKeys.has("ownerBilling"),
    droppedOldCliCount,
    droppedTombstonedCount,
  };

  const anythingRestoredOrCleaned =
    restored.machineSignIns > 0 ||
    restored.agentUse ||
    restored.accountUse ||
    restored.placesAndYeses ||
    restored.operatorDisabled ||
    restored.externalCliRemoved ||
    restored.ownerBilling ||
    restored.droppedOldCliCount > 0 ||
    restored.droppedTombstonedCount > 0;

  return {
    healed: true,
    ...(anythingRestoredOrCleaned
      ? {
          event: {
            kind: "restored" as const,
            sidecarSavedAt: sidecar.savedAt,
            ...(rewrittenAt !== undefined && Number.isFinite(rewrittenAt) ? { rewrittenAt } : {}),
            healedAt: now,
            restored,
          },
        }
      : {}),
  };
}

/**
 * True when `1p.db` already exists on disk and holds the `2026-11-14-account-places-per-kind`
 * migration marker. Never creates `1p.db` if absent.
 */
export function hasAccountPlacesMigrationMarker(): boolean {
  try {
    const dbPath = resolvePlayerOneDbPath();
    if (!fs.existsSync(dbPath)) {
      return false;
    }
    const row = getPlayerOneDb()
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get(playerOneMigrationMarkerKey(ACCOUNT_PLACES_PER_KIND_MIGRATION_ID)) as { value?: unknown } | undefined;
    return typeof row?.value === "string";
  } catch {
    return false;
  }
}

/**
 * True when the store holds at least one real API key credential (excluding
 * local non-secret stand-in markers such as Ollama). The `2026-11-14-account-places-per-kind`
 * migration always writes `accountKindPlaces` for every API key, whereas an
 * OAuth-only install may legitimately have empty `accountKindPlaces`.
 */
export function storeHasNonLocalApiKey(store: AuthProfileStore): boolean {
  for (const credential of Object.values(store.profiles ?? {})) {
    if (credential?.type !== "api_key") {
      continue;
    }
    if (typeof credential.key === "string" && isNonSecretApiKeyMarker(credential.key)) {
      continue;
    }
    return true;
  }
  return false;
}

function hasAnyStoredPlaces(store: AuthProfileStore): boolean {
  return (
    (store.accountPlace !== undefined && Object.keys(store.accountPlace).length > 0) ||
    (store.accountKindPlaces !== undefined && Object.keys(store.accountKindPlaces).length > 0)
  );
}

/**
 * Tightened no-sidecar stripped-store detector:
 * - store lacks `arcFormat` and has no sidecar;
 * - `1p.db` holds the `2026-11-14-account-places-per-kind` marker;
 * - store contains at least one non-local API key;
 * - neither `accountPlace` nor `accountKindPlaces` has any entry.
 */
export function isStrippedStoreWithoutSidecar(store: AuthProfileStore, context: StrippedStoreGuardContext): boolean {
  if (store.arcFormat !== undefined || context.hasSidecar || !context.hasPlacesMigrationMarker) {
    return false;
  }
  if (!storeHasNonLocalApiKey(store)) {
    return false;
  }
  return !hasAnyStoredPlaces(store);
}

/**
 * True when `store` reads as stripped by a legacy fixed-payload writer, either
 * with a sidecar awaiting heal or matching the tightened no-sidecar signature.
 */
export function isStoreStripped(store: AuthProfileStore, context: StrippedStoreGuardContext): boolean {
  if (store.arcFormat !== undefined) {
    return false;
  }
  if (context.hasSidecar) {
    return true;
  }
  return isStrippedStoreWithoutSidecar(store, context);
}
