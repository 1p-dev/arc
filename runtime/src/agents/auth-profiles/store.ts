import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { OAuthCredentials } from "@earendil-works/pi-ai";
import { type AccountYes, isAccountPlace, isAccountYesVia } from "../../canon/account-routability.js";
import { ACCOUNT_USE_STORE_KEY_LIST, type AccountUseSetting, parseAccountUseSetting } from "../../canon/account-use.js";
import { isBillingPhrase, PAID_EXTRA_METADATA_KEY } from "../../canon/billing-phrase.js";
import { normalizeLegacyAuthProfileStore } from "../../canon/legacy-names.js";
import { parseOwnerBillingSetting } from "../../canon/owner-billing.js";
import { isRoutingKind, type RoutingKind } from "../../canon/routing-kinds.js";
import { resolveOAuthPath } from "../../config/paths.js";
import { coerceSecretRef, isValidEnvSecretRefId } from "../../config/types.secrets.js";
import { fileChangeStamp } from "../../infra/file-change-stamp.js";
import { loadJsonFile } from "../../infra/json-file.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { COPILOT_MODELS_METADATA_KEY } from "../providers/github-copilot-api.js";
import { withAuthStoreTransactionLock } from "./auth-store-transaction-lock.js";
import {
  AUTH_STORE_ARC_FORMAT,
  AUTH_STORE_LOCK_OPTIONS,
  AUTH_STORE_STAGE_SLOW_MS,
  AUTH_STORE_VERSION,
  EXTERNAL_CLI_SYNC_TTL_MS,
  log,
} from "./constants.js";
import { environmentReferenceOf } from "./credential-state.js";
import { syncExternalCliCredentials } from "./external-cli-sync.js";
import { reconcileAuthProfileStoreReferences } from "./integrity.js";
import {
  machineSignInIdMatches,
  parseMachineSignInCredential,
  storedSecretRefOf,
} from "./machine-sign-in-credential.js";
import { pruneModelCooldowns } from "./model-cooldowns.js";
import { resolveAuthStorePath, resolveLegacyAuthStorePath } from "./paths.js";
import {
  coerceArcFormat,
  GATEWAY_STORE_KEYS,
  healStrippedStoreFromSidecar,
  noteReadOnlyStripDetected,
  readAuthStoreSidecar,
  recordStoreHealEvent,
  type StoreHealEvent,
  writeAuthStoreWithSidecarAsync,
  writeAuthStoreWithSidecarSync,
} from "./store-sidecar.js";
import type { AccountKindPlaces, AuthProfileCredential, AuthProfileStore, ProfileUsageStats } from "./types.js";
import { sanitizeCredentialVirtualAccountFields } from "./virtual-account-fields.js";

type LegacyAuthStore = Record<string, AuthProfileCredential>;
type CredentialRejectReason =
  | "non_object"
  | "invalid_type"
  | "missing_provider"
  | "environment_reference"
  | "invalid_machine";
type RejectedCredentialEntry = { key: string; reason: CredentialRejectReason };
export type AuthProfileStoreLoadMode = "default" | "canonical-no-external-sync";
type LoadAuthProfileStoreOptions = {
  allowKeychainPrompt?: boolean;
  mode?: AuthProfileStoreLoadMode;
  readOnly?: boolean;
};

type AuthProfileStoreLoadResult = {
  store: AuthProfileStore;
  persistOnMutation: boolean;
  inheritedFromMain?: boolean;
  legacyPathToDelete?: string;
  healedEvent?: StoreHealEvent;
};

function shouldSyncExternalCliCredentials(options?: LoadAuthProfileStoreOptions): boolean {
  return options?.mode !== "canonical-no-external-sync";
}

/** The credential types that hold (or point at) a secret. A `machine` entry is read apart (`parseMachineSignInEntry`). */
const AUTH_PROFILE_TYPES = new Set<AuthProfileCredential["type"]>(["api_key", "oauth", "token"]);

/**
 * Top-level keys the runtime does not own -- e.g. the player-one plugin's
 * `accounts` map of parsed sign-in identities, written into the same file by
 * an out-of-process writer. Every load/save here must carry them through
 * untouched, or the next usage-stats save erases that writer's data.
 */
export function collectForeignStoreKeys(source: object): Record<string, unknown> {
  const foreign: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (!GATEWAY_STORE_KEYS.has(key)) {
      foreign[key] = value;
    }
  }
  return foreign;
}

const runtimeAuthStoreSnapshots = new Map<string, AuthProfileStore>();
const loadedAuthStoreCache = new Map<string, { mtimeMs: number | null; syncedAtMs: number; store: AuthProfileStore }>();
/**
 * The read-only load the snapshot overlay takes its live availability state from, per requested store, kept while
 * neither file it read has changed (overlayFreshAvailabilityState). Never handed out: the overlay copies what it takes.
 */
const freshAvailabilityCache = new Map<string, { stamp: string; store: AuthProfileStore }>();

// Every mutation reloads and replaces the whole JSON file. Serialise by resolved
// store identity before taking the cross-process SQLite transaction lock.
const authProfileStoreMutationQueue = new KeyedAsyncQueue();
const AUTH_STORE_IDENTITY_LOCK_MAX_ATTEMPTS = 4;

function resolveAuthProfileStorePathIdentity(authPath: string): string {
  try {
    return fs.realpathSync(authPath);
  } catch {
    return authPath;
  }
}

/**
 * Stable process-local identity for one canonical auth store.
 *
 * Real-path resolution keeps symlinked single-store agents together while
 * preserving isolation for legacy per-agent stores that reuse profile ids.
 */
export function resolveAuthProfileStoreIdentity(agentDir?: string): string {
  return resolveAuthProfileStorePathIdentity(resolveAuthStorePath(agentDir));
}

function resolveRuntimeStoreKey(agentDir?: string): string {
  return resolveAuthStorePath(agentDir);
}

function cloneAuthProfileStore(store: AuthProfileStore): AuthProfileStore {
  const cloned = structuredClone(store);
  reconcileAuthProfileStoreReferences(cloned);
  return cloned;
}

function resolveRuntimeAuthProfileStore(agentDir?: string): AuthProfileStore | null {
  if (runtimeAuthStoreSnapshots.size === 0) {
    return null;
  }

  const mainKey = resolveRuntimeStoreKey(undefined);
  const requestedKey = resolveRuntimeStoreKey(agentDir);
  const mainStore = runtimeAuthStoreSnapshots.get(mainKey);
  const requestedStore = runtimeAuthStoreSnapshots.get(requestedKey);

  if (!agentDir || requestedKey === mainKey) {
    if (!mainStore) {
      return null;
    }
    return cloneAuthProfileStore(mainStore);
  }

  if (mainStore && requestedStore) {
    return mergeAuthProfileStores(cloneAuthProfileStore(mainStore), cloneAuthProfileStore(requestedStore));
  }
  if (requestedStore) {
    return cloneAuthProfileStore(requestedStore);
  }
  if (mainStore) {
    return cloneAuthProfileStore(mainStore);
  }

  return null;
}

export function replaceRuntimeAuthProfileStoreSnapshots(
  entries: Array<{ agentDir?: string; store: AuthProfileStore }>,
): void {
  authProfileStoreGeneration.generation += 1;
  runtimeAuthStoreSnapshots.clear();
  for (const entry of entries) {
    runtimeAuthStoreSnapshots.set(resolveRuntimeStoreKey(entry.agentDir), cloneAuthProfileStore(entry.store));
  }
}

const AUTH_PROFILE_STORE_GENERATION_KEY = Symbol.for("player-one.auth-profiles.store-generation");
const authProfileStoreGeneration = resolveGlobalSingleton<{ generation: number }>(
  AUTH_PROFILE_STORE_GENERATION_KEY,
  () => ({ generation: 0 }),
);

/**
 * Process-wide monotonic counter bumped on every in-process auth-profile store
 * write or cache clear. Held on a `Symbol.for` slot so plugin and gateway
 * module graphs share the same counter.
 */
export function getAuthProfileStoreGeneration(): number {
  return authProfileStoreGeneration.generation;
}

/**
 * Stable file-change stamp for the on-disk auth-profiles file (inode, size,
 * mtime, ctime, `"absent"` on ENOENT, or `undefined` when within the settle
 * window or unreadable). Take before reading; skip caching when `undefined`.
 */
export function getAuthProfileStoreFileStamp(agentDir?: string, now?: number): string | undefined {
  return fileChangeStamp(resolveAuthStorePath(agentDir), now);
}

const snapshotsClearedListeners = new Set<() => void>();

/**
 * Run `listener` after every `clearRuntimeAuthProfileStoreSnapshots`, which every write that adds, removes or replaces
 * an account calls. Listeners must be cheap and must not throw; the pool-membership reconcile coalesces its own runs.
 * Returns the unsubscribe.
 */
export function onAuthProfileStoreSnapshotsCleared(listener: () => void): () => void {
  snapshotsClearedListeners.add(listener);
  return () => snapshotsClearedListeners.delete(listener);
}

export function clearRuntimeAuthProfileStoreSnapshots(): void {
  for (const listener of snapshotsClearedListeners) {
    try {
      listener();
    } catch {
      // An observer never turns a cache clear into a failed write.
    }
  }
  authProfileStoreGeneration.generation += 1;
  runtimeAuthStoreSnapshots.clear();
  loadedAuthStoreCache.clear();
  freshAvailabilityCache.clear();
  if (readScope) {
    readScope.stores.clear();
  }
}

/**
 * One synchronous piece of work that reads the accounts store many times, such
 * as one route resolution judging every candidate row. Inside it,
 * `ensureAuthProfileStore` loads each store once and hands every later reader
 * the same object, so the cost of a resolution no longer grows with the number
 * of rows it judges. Readers in a scope must not change the store they are
 * given; writers load their own under the store lock and never see it.
 *
 * Synchronous only: the scope ends when `fn` returns, before any awaited work
 * could run, so it can never hold a store across an await or leak into another
 * caller's work. A function that returns a promise is refused.
 */
type AuthProfileStoreReadScope = { stores: Map<string, AuthProfileStore> };
let readScope: AuthProfileStoreReadScope | undefined;

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export function withAuthProfileStoreReadScope<T>(fn: () => T): T extends PromiseLike<unknown> ? never : T {
  const outer = readScope;
  if (!outer) {
    readScope = { stores: new Map() };
  }
  try {
    const result = fn();
    if (isPromiseLike(result)) {
      throw new Error(
        "withAuthProfileStoreReadScope takes a synchronous function; an async one would outlive its scope",
      );
    }
    return result as T extends PromiseLike<unknown> ? never : T;
  } finally {
    if (!outer) {
      readScope = undefined;
    }
  }
}

/** Whether a read scope is open (for tests and diagnostics). */
export function isAuthProfileStoreReadScopeOpen(): boolean {
  return readScope !== undefined;
}

function readScopeKey(agentDir: string | undefined): string {
  // Keyed by the file only: no load reads the prompt option (the external CLI sync it once reached takes none), so
  // every reader of one file gets what a fresh load would have given it.
  return resolveAuthStorePath(agentDir);
}

function readAuthStoreMtimeMs(authPath: string): number | null {
  try {
    return fs.statSync(authPath).mtimeMs;
  } catch {
    return null;
  }
}

async function readAuthStoreMtimeMsAsync(authPath: string): Promise<number | null> {
  try {
    return (await fsPromises.stat(authPath)).mtimeMs;
  } catch {
    return null;
  }
}

function readCachedAuthProfileStore(authPath: string, mtimeMs: number | null): AuthProfileStore | null {
  const cached = loadedAuthStoreCache.get(authPath);
  if (!cached || cached.mtimeMs !== mtimeMs) {
    return null;
  }
  if (Date.now() - cached.syncedAtMs >= EXTERNAL_CLI_SYNC_TTL_MS) {
    return null;
  }
  return cloneAuthProfileStore(cached.store);
}

function writeCachedAuthProfileStore(authPath: string, mtimeMs: number | null, store: AuthProfileStore): void {
  loadedAuthStoreCache.set(authPath, {
    mtimeMs,
    syncedAtMs: Date.now(),
    store: cloneAuthProfileStore(store),
  });
}

async function forgetPresentRemovedAccounts(profiles: Readonly<Record<string, unknown>>): Promise<void> {
  try {
    const { readRemovedAccounts, forgetRemovedAccounts } = await import("../routing/removed-accounts.js");
    const removed = readRemovedAccounts();
    if (removed.size === 0) {
      return;
    }
    const present: string[] = [];
    for (const id of removed.keys()) {
      if (Object.hasOwn(profiles, id)) {
        present.push(id);
      }
    }
    if (present.length > 0) {
      forgetRemovedAccounts(present);
    }
  } catch {
    // Best-effort clear: run-time readers also verify the id is absent from store.profiles.
  }
}

export async function updateAuthProfileStoreWithLock(params: {
  agentDir?: string;
  loadMode?: AuthProfileStoreLoadMode;
  updater: (store: AuthProfileStore) => boolean | Promise<boolean>;
  /**
   * The write sets an account's credential: drop the frozen runtime snapshots after it even when the stored profile
   * reads the same, as a key rotated in place under the same Vault item does (the snapshot holds the old key).
   */
  accountWrite?: boolean;
  /** Runs synchronously after the atomic save, before the keyed mutation is released. */
  onSavedSync?: (store: AuthProfileStore) => void;
}): Promise<AuthProfileStore | null> {
  const authPath = resolveAuthStorePath(params.agentDir);

  try {
    let savedProfiles: Readonly<Record<string, unknown>> | undefined;
    const saved = await withAuthProfileStoreLock({
      agentDir: params.agentDir,
      task: async () => {
        // Locked writers must reload from disk, not from any runtime snapshot.
        // Otherwise a live runtime can overwrite fresher CLI/config-auth writes
        // with stale in-memory auth state during usage/cooldown updates.
        const loaded = loadAuthProfileStoreForAgentDetailed(
          params.agentDir,
          { mode: params.loadMode },
          { forMutation: true },
        );
        const store = loaded.store;
        // If the store is present-but-unreadable, loadAuthProfileStoreForAgent
        // returns an EMPTY store and records a load error. Saving that (plus the
        // updater's change) would clobber every existing profile. Background
        // usage/cooldown writers must never destroy credentials over a transient
        // read/permission/corruption error -- skip the write entirely.
        if (getAuthStoreLoadError(params.agentDir)) {
          log.warn("skipping auth store update: the store is currently unreadable (refusing to overwrite it)", {
            path: authPath,
          });
          return null;
        }
        // The accounts as loaded, to tell whether this write adds, removes or replaces one (below).
        const accountsBefore = structuredClone(store.profiles);
        const updaterChanged = await params.updater(store);
        if (updaterChanged || loaded.persistOnMutation) {
          reconcileAuthProfileStoreReferences(store);
          await saveAuthProfileStoreAsync(store, params.agentDir);
          if (loaded.healedEvent) {
            if (loaded.healedEvent.kind === "restored") {
              const r = loaded.healedEvent.restored;
              log.warn(
                `evt=auth_store_healed machineSignIns=${r.machineSignIns} agentUse=${r.agentUse} accountUse=${r.accountUse} placesAndYeses=${r.placesAndYeses} operatorDisabled=${r.operatorDisabled} externalCliRemoved=${r.externalCliRemoved} ownerBilling=${r.ownerBilling} droppedOldCli=${r.droppedOldCliCount} droppedTombstoned=${r.droppedTombstonedCount}`,
              );
            }
            recordStoreHealEvent(loaded.healedEvent);
          }
          // A write that adds, removes or replaces an account drops the frozen runtime snapshots, as an OAuth sign-in
          // does, so the running gateway reads the accounts from disk from now on. The snapshot overlay refreshes only
          // availability state and settings: without this, an account written while the gateway runs (a Player One
          // plan from the platform's nudge, a managed key, a plugin's sign-in) stayed unseen until a restart, and a
          // removed one kept serving. That covers a credential write that stores the same profile (a key rotated in
          // place under its Vault item) and accounts the load itself brought in (a legacy file, a CLI sync, the main
          // agent's), which are saved here too. A write that changes only usage, order or settings keeps the snapshots.
          if (params.accountWrite || loaded.persistOnMutation || !isDeepStrictEqual(accountsBefore, store.profiles)) {
            clearRuntimeAuthProfileStoreSnapshots();
            savedProfiles = store.profiles;
          }
          if (loaded.inheritedFromMain) {
            log.info("inherited auth-profiles from main agent", { agentDir: params.agentDir });
          }
          if (loaded.legacyPathToDelete) {
            try {
              await fsPromises.unlink(loaded.legacyPathToDelete);
            } catch (err) {
              if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
                log.warn("failed to delete legacy auth.json after migration", {
                  err,
                  legacyPath: loaded.legacyPathToDelete,
                });
              }
            }
          }
        }
        if (updaterChanged) {
          try {
            params.onSavedSync?.(store);
          } catch {
            // Persistence already succeeded. A live-runtime observer must never
            // turn that into a reported refresh failure and invite a second
            // exchange with a one-time refresh token.
            log.warn("auth store post-save observer failed", { path: authPath });
          }
        }
        return store;
      },
    });
    if (saved && savedProfiles) {
      await forgetPresentRemovedAccounts(savedProfiles);
    }
    return saved;
  } catch {
    return null;
  }
}

async function withAuthProfileStoreIdentityLock<T>(params: {
  resolveIdentity: () => string;
  task: () => Promise<T>;
}): Promise<T> {
  for (let attempt = 0; attempt < AUTH_STORE_IDENTITY_LOCK_MAX_ATTEMPTS; attempt += 1) {
    const lockedIdentity = params.resolveIdentity();
    const outcome = await authProfileStoreMutationQueue.enqueue(lockedIdentity, async () => {
      return await withAuthStoreTransactionLock({
        canonicalAuthPath: lockedIdentity,
        options: AUTH_STORE_LOCK_OPTIONS,
        task: async () => {
          // Boot migration may replace a per-agent file with a canonical symlink
          // while this writer waits. Never follow that new path while holding
          // only the old source identity's lock; release and acquire again.
          if (params.resolveIdentity() !== lockedIdentity) {
            return { status: "identity_changed" } as const;
          }
          return { status: "completed", value: await params.task() } as const;
        },
      });
    });
    if (outcome.status === "completed") {
      return outcome.value;
    }
  }
  throw new Error(`auth profile store identity changed during ${AUTH_STORE_IDENTITY_LOCK_MAX_ATTEMPTS} lock attempts`);
}

/** Serialise a whole auth-store mutation in-process and across processes. */
export async function withAuthProfileStoreLock<T>(params: { agentDir?: string; task: () => Promise<T> }): Promise<T> {
  return await withAuthProfileStoreIdentityLock({
    resolveIdentity: () => resolveAuthProfileStoreIdentity(params.agentDir),
    task: params.task,
  });
}

export const __testing = {
  AUTH_STORE_IDENTITY_LOCK_MAX_ATTEMPTS,
  withAuthProfileStoreIdentityLock,
};

/**
 * Normalise a raw auth-profiles.json credential entry.
 *
 * The official format uses `type` and (for api_key credentials) `key`.
 * A common mistake — caused by the similarity with the `1p.json`
 * `auth.profiles` section which uses `mode` — is to write `mode` instead of
 * `type` and `apiKey` instead of `key`.  Accept both spellings so users don't
 * silently lose their credentials.
 */
function normalizeRawCredentialEntry(raw: Record<string, unknown>): Partial<AuthProfileCredential> {
  const entry = { ...raw } as Record<string, unknown>;
  // mode → type alias (1p.json uses "mode"; auth-profiles.json uses "type")
  if (!("type" in entry) && typeof entry["mode"] === "string") {
    entry["type"] = entry["mode"];
  }
  // apiKey → key alias for ApiKeyCredential
  if (!("key" in entry) && typeof entry["apiKey"] === "string") {
    entry["key"] = entry["apiKey"];
  }
  return entry as Partial<AuthProfileCredential>;
}

function parseCredentialEntry(
  raw: unknown,
  fallbackProvider?: string,
): { ok: true; credential: AuthProfileCredential } | { ok: false; reason: CredentialRejectReason } {
  if (!raw || typeof raw !== "object") {
    return { ok: false, reason: "non_object" };
  }
  const typed = normalizeRawCredentialEntry(raw as Record<string, unknown>);
  if (!AUTH_PROFILE_TYPES.has(typed.type as AuthProfileCredential["type"])) {
    return { ok: false, reason: "invalid_type" };
  }
  const provider = typed.provider ?? fallbackProvider;
  if (typeof provider !== "string" || provider.trim().length === 0) {
    return { ok: false, reason: "missing_provider" };
  }
  // A profile whose key only points at an environment variable is not a
  // connection (operator, 2026-11-13): it is removed on load, so nothing
  // counts or resolves it, and the next save leaves it out of the file. The
  // boot names its variable in the re-add notice first
  // (gateway/provider-readd-env-keys.ts).
  if (environmentReferenceOf(typed)) {
    return { ok: false, reason: "environment_reference" };
  }
  if (typed.type === "api_key") {
    sanitizeCredentialVirtualAccountFields(typed as Record<string, unknown>);
  }
  return {
    ok: true,
    credential: {
      ...typed,
      provider,
    } as AuthProfileCredential,
  };
}

/**
 * A stored `machine` entry (a sign-in held on a computer, canon `machine-sign-in.ts`), or why it is dropped. Its id
 * must be the one its provider, computer and home give (`google-antigravity:<nodeId>`, `~<home>` after it for a home
 * of its own), so one sign-in has one account and
 * no other id can carry it. Only the legacy single-file store has no such entries: it predates them.
 */
function parseMachineSignInEntry(profileId: string, raw: unknown): ReturnType<typeof parseCredentialEntry> | undefined {
  if (!raw || typeof raw !== "object" || (raw as Record<string, unknown>).type !== "machine") {
    return undefined;
  }
  const account = parseMachineSignInCredential(raw as Record<string, unknown>);
  if (!account || !machineSignInIdMatches(profileId, account)) {
    return { ok: false, reason: "invalid_machine" };
  }
  return { ok: true, credential: account };
}

function warnRejectedCredentialEntries(source: string, rejected: RejectedCredentialEntry[]): void {
  if (rejected.length === 0) {
    return;
  }
  const reasons = rejected.reduce(
    (acc, current) => {
      acc[current.reason] = (acc[current.reason] ?? 0) + 1;
      return acc;
    },
    {} as Partial<Record<CredentialRejectReason, number>>,
  );
  log.warn("ignored invalid auth profile entries during store load", {
    source,
    dropped: rejected.length,
    reasons,
    keys: rejected.slice(0, 10).map((entry) => entry.key),
  });
}

function coerceLegacyStore(raw: unknown): LegacyAuthStore | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if ("profiles" in record) {
    return null;
  }
  const entries: LegacyAuthStore = {};
  const rejected: RejectedCredentialEntry[] = [];
  for (const [key, value] of Object.entries(record)) {
    const parsed = parseCredentialEntry(value, key);
    if (!parsed.ok) {
      rejected.push({ key, reason: parsed.reason });
      continue;
    }
    entries[key] = parsed.credential;
  }
  warnRejectedCredentialEntries("auth.json", rejected);
  return Object.keys(entries).length > 0 ? entries : null;
}

function coerceAuthStore(raw: unknown): AuthProfileStore | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  // A store an older build wrote: its ref providers, renamed provider and
  // profile ids and vault cut-over marker read as this build's (ruling 45).
  // The next save writes them that way.
  const record = normalizeLegacyAuthProfileStore(raw) as Record<string, unknown>;
  if (!record.profiles || typeof record.profiles !== "object") {
    return null;
  }
  const profiles = record.profiles as Record<string, unknown>;
  const normalized: Record<string, AuthProfileCredential> = {};
  const rejected: RejectedCredentialEntry[] = [];
  for (const [key, value] of Object.entries(profiles)) {
    const parsed = parseMachineSignInEntry(key, value) ?? parseCredentialEntry(value);
    if (!parsed.ok) {
      rejected.push({ key, reason: parsed.reason });
      continue;
    }
    normalized[key] = parsed.credential;
  }
  warnRejectedCredentialEntries("auth-profiles.json", rejected);
  const order =
    record.order && typeof record.order === "object"
      ? Object.entries(record.order as Record<string, unknown>).reduce(
          (acc, [provider, value]) => {
            if (!Array.isArray(value)) {
              return acc;
            }
            const list = value.map((entry) => (typeof entry === "string" ? entry.trim() : "")).filter(Boolean);
            if (list.length === 0) {
              return acc;
            }
            acc[provider] = list;
            return acc;
          },
          {} as Record<string, string[]>,
        )
      : undefined;
  const arcFormat = coerceArcFormat(record.arcFormat);
  return {
    ...collectForeignStoreKeys(record),
    version: Number(record.version ?? AUTH_STORE_VERSION),
    ...(arcFormat !== undefined ? { arcFormat } : {}),
    profiles: normalized,
    order,
    lastGood:
      record.lastGood && typeof record.lastGood === "object" ? (record.lastGood as Record<string, string>) : undefined,
    usageStats: coerceUsageStats(record.usageStats),
    operatorDisabled: coerceOperatorDisabled(record.operatorDisabled),
    accountPlace: coerceAccountPlace(record.accountPlace),
    accountKindPlaces: coerceAccountKindPlaces(record.accountKindPlaces),
    accountYes: coerceAccountYes(record.accountYes),
    accountYesSince: coerceAccountYesSince(record.accountYesSince),
    agentUse: coerceAgentUse(record.agentUse),
    arcUse: coerceAccountUse(record.arcUse),
    unattendedUse: coerceAccountUse(record.unattendedUse),
    othersUse: coerceAccountUse(record.othersUse),
    accountUseSince: coerceAccountYesSince(record.accountUseSince),
    ownerBilling: coerceOwnerBilling(record.ownerBilling),
  };
}

/** Prune expired per-model cooldowns from loaded or outgoing `usageStats` maps. */
function coerceUsageStats(raw: unknown, now: number = Date.now()): AuthProfileStore["usageStats"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const entries: Record<string, ProfileUsageStats> = {};
  for (const [profileId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    const stats = { ...(value as ProfileUsageStats) };
    if ("modelCooldowns" in stats) {
      const pruned = pruneModelCooldowns(stats.modelCooldowns, now);
      if (pruned) {
        stats.modelCooldowns = pruned;
      } else {
        delete stats.modelCooldowns;
      }
    }
    entries[profileId] = stats;
  }
  return Object.keys(entries).length > 0 ? entries : undefined;
}

/** One well-formed yes, or undefined: a malformed record is no yes, so a use that bills waits for the operator. */
function coerceOneYes(raw: unknown): AccountYes | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  if (
    (record.by !== "operator" && record.by !== "upgrade") ||
    typeof record.at !== "number" ||
    !Number.isFinite(record.at) ||
    !isAccountYesVia(record.via) ||
    !isBillingPhrase(record.phrase)
  ) {
    return undefined;
  }
  return { by: record.by, at: record.at, via: record.via, phrase: record.phrase };
}

/** Keep only well-formed yes records, kind by kind; a malformed one is dropped, never a failed load. */
export function coerceAccountYes(raw: unknown): AuthProfileStore["accountYes"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const entries: NonNullable<AuthProfileStore["accountYes"]> = {};
  for (const [profileId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    const kinds: Partial<Record<RoutingKind, AccountYes>> = {};
    for (const [kind, yes] of Object.entries(value as Record<string, unknown>)) {
      const coerced = isRoutingKind(kind) ? coerceOneYes(yes) : undefined;
      if (coerced && isRoutingKind(kind)) {
        kinds[kind] = coerced;
      }
    }
    if (Object.keys(kinds).length > 0) {
      entries[profileId] = kinds;
    }
  }
  return Object.keys(entries).length > 0 ? entries : undefined;
}

/** The time the upgrade recorded every automatic use, or undefined when it has not run. */
export function coerceAccountYesSince(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

/** Keep only well-formed agent-use settings; a malformed one degrades to "never set" (the default), never a failed load. */
export function coerceAgentUse(raw: unknown): AuthProfileStore["agentUse"] {
  return coerceAccountUse(raw);
}

/**
 * Keep only well-formed settings of one account-use switch (canon `account-use.ts`); a malformed one degrades to "never
 * set" (the provider's default), never a failed load.
 */
export function coerceAccountUse(raw: unknown): Record<string, AccountUseSetting> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const entries: Record<string, AccountUseSetting> = {};
  for (const [profileId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (profileId === "__proto__" || profileId === "constructor" || profileId === "prototype") {
      continue;
    }
    const setting = parseAccountUseSetting(value);
    if (setting) {
      entries[profileId] = setting;
    }
  }
  return Object.keys(entries).length > 0 ? entries : undefined;
}

/** Keep only well-formed owner billing settings; malformed values degrade to Not set (potentially billable). */
export function coerceOwnerBilling(raw: unknown): AuthProfileStore["ownerBilling"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const entries: NonNullable<AuthProfileStore["ownerBilling"]> = {};
  for (const [profileId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (profileId === "__proto__" || profileId === "constructor" || profileId === "prototype") {
      continue;
    }
    const setting = parseOwnerBillingSetting(value);
    if (setting) {
      entries[profileId] = setting;
    }
  }
  return Object.keys(entries).length > 0 ? entries : undefined;
}

/** Keep only well-formed places; a malformed one degrades to "never placed", never a failed load. */
export function coerceAccountPlace(raw: unknown): AuthProfileStore["accountPlace"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const entries: NonNullable<AuthProfileStore["accountPlace"]> = {};
  for (const [profileId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (isAccountPlace(value)) {
      entries[profileId] = value;
    }
  }
  return Object.keys(entries).length > 0 ? entries : undefined;
}

/** Keep only well-formed per-kind places; a malformed one degrades to "never placed", never a failed load. */
export function coerceAccountKindPlaces(raw: unknown): AuthProfileStore["accountKindPlaces"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const entries: NonNullable<AuthProfileStore["accountKindPlaces"]> = {};
  for (const [profileId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    const record = value as Record<string, unknown>;
    const places: NonNullable<AccountKindPlaces["places"]> = {};
    if (record.places && typeof record.places === "object" && !Array.isArray(record.places)) {
      for (const [kind, place] of Object.entries(record.places as Record<string, unknown>)) {
        // A present place that is not one this build knows is read as out of automatic use: a store a later build
        // wrote, or a hand edit, must never turn a use that bills on.
        if (isRoutingKind(kind) && kind !== "chat") {
          places[kind] = isAccountPlace(place) ? place : "not_routable";
        }
      }
    }
    const stepOpenAt =
      typeof record.stepOpenAt === "number" && Number.isFinite(record.stepOpenAt) ? record.stepOpenAt : undefined;
    entries[profileId] = {
      places,
      ...(stepOpenAt !== undefined ? { stepOpenAt } : {}),
      ...(stepOpenAt !== undefined && record.everyUseWaits === true ? { everyUseWaits: true as const } : {}),
      ...(record.harnessesWaitForChat === true ? { harnessesWaitForChat: true as const } : {}),
      ...(typeof record.settledAt === "number" && Number.isFinite(record.settledAt)
        ? { settledAt: record.settledAt }
        : {}),
    };
  }
  return Object.keys(entries).length > 0 ? entries : undefined;
}

/** Keep only well-formed operator-disable entries; a malformed one must
 * degrade to "not disabled", never crash a load (an invalid store entry is a
 * dropped row, not a boot failure). */
function coerceOperatorDisabled(raw: unknown): AuthProfileStore["operatorDisabled"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const entries: NonNullable<AuthProfileStore["operatorDisabled"]> = {};
  for (const [profileId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") {
      continue;
    }
    const record = value as Record<string, unknown>;
    const setAt = record.setAt;
    if (typeof setAt !== "number" || !Number.isFinite(setAt)) {
      continue;
    }
    const until = record.until;
    if (until !== undefined && (typeof until !== "number" || !Number.isFinite(until))) {
      continue;
    }
    const note = record.note;
    entries[profileId] = {
      setAt,
      ...(until === undefined ? {} : { until }),
      ...(typeof note === "string" && note.trim() ? { note } : {}),
    };
  }
  return Object.keys(entries).length > 0 ? entries : undefined;
}

function mergeRecord<T>(base?: Record<string, T>, override?: Record<string, T>): Record<string, T> | undefined {
  if (!base && !override) {
    return undefined;
  }
  if (!base) {
    return { ...override };
  }
  if (!override) {
    return { ...base };
  }
  return { ...base, ...override };
}

/** Whether the merged view keeps the operator's yes: the agent store's own mark when it holds accounts, else main's. */
export function mergedAccountYesSince(base: AuthProfileStore, override: AuthProfileStore): number | undefined {
  return Object.keys(override.profiles ?? {}).length > 0 ? override.accountYesSince : base.accountYesSince;
}

function mergeAuthProfileStores(base: AuthProfileStore, override: AuthProfileStore): AuthProfileStore {
  if (
    Object.keys(override.profiles).length === 0 &&
    !override.order &&
    !override.lastGood &&
    !override.usageStats &&
    !override.operatorDisabled &&
    !override.accountPlace &&
    !override.accountKindPlaces &&
    !override.accountYes &&
    !override.agentUse &&
    !override.arcUse &&
    !override.unattendedUse &&
    !override.othersUse &&
    !override.ownerBilling &&
    override.accountYesSince === undefined &&
    override.accountUseSince === undefined
  ) {
    reconcileAuthProfileStoreReferences(base);
    return base;
  }
  const mergedArcFormat = override.arcFormat ?? base.arcFormat;
  const merged: AuthProfileStore = {
    ...collectForeignStoreKeys(base),
    ...collectForeignStoreKeys(override),
    version: Math.max(base.version, override.version ?? base.version),
    ...(mergedArcFormat !== undefined ? { arcFormat: mergedArcFormat } : {}),
    profiles: { ...base.profiles, ...override.profiles },
    order: mergeRecord(base.order, override.order),
    lastGood: mergeRecord(base.lastGood, override.lastGood),
    usageStats: mergeRecord(base.usageStats, override.usageStats),
    operatorDisabled: mergeRecord(base.operatorDisabled, override.operatorDisabled),
    accountPlace: mergeRecord(base.accountPlace, override.accountPlace),
    accountKindPlaces: mergeRecord(base.accountKindPlaces, override.accountKindPlaces),
    accountYes: mergeRecord(base.accountYes, override.accountYes),
    agentUse: mergeRecord(base.agentUse, override.agentUse),
    arcUse: mergeRecord(base.arcUse, override.arcUse),
    unattendedUse: mergeRecord(base.unattendedUse, override.unattendedUse),
    othersUse: mergeRecord(base.othersUse, override.othersUse),
    ownerBilling: mergeRecord(base.ownerBilling, override.ownerBilling),
    // The upgrade records the main store's uses. An agent's own store (the single store switched off) that holds
    // accounts of its own is kept by its own mark: one the upgrade never recorded keeps the places' answer, as
    // before, rather than holding its keys for want of a yes nobody was asked for.
    accountYesSince: mergedAccountYesSince(base, override),
    // The switches' upgrade mark goes with the store whose switches it recorded, as the yes mark does.
    accountUseSince: Object.keys(override.profiles ?? {}).length > 0 ? override.accountUseSince : base.accountUseSince,
  };
  reconcileAuthProfileStoreReferences(merged);
  return merged;
}

function mergeOAuthFileIntoStore(store: AuthProfileStore): boolean {
  const oauthPath = resolveOAuthPath();
  const oauthRaw = loadJsonFile(oauthPath);
  if (!oauthRaw || typeof oauthRaw !== "object") {
    return false;
  }
  const oauthEntries = oauthRaw as Record<string, OAuthCredentials>;
  let mutated = false;
  for (const [provider, creds] of Object.entries(oauthEntries)) {
    if (!creds || typeof creds !== "object") {
      continue;
    }
    const profileId = `${provider}:default`;
    if (store.profiles[profileId]) {
      continue;
    }
    store.profiles[profileId] = {
      type: "oauth",
      provider,
      ...creds,
    };
    mutated = true;
  }
  return mutated;
}

function applyLegacyStore(store: AuthProfileStore, legacy: LegacyAuthStore): void {
  for (const [provider, cred] of Object.entries(legacy)) {
    const profileId = `${provider}:default`;
    if (cred.type === "api_key") {
      store.profiles[profileId] = {
        type: "api_key",
        provider: cred.provider ?? provider,
        key: cred.key,
        ...(cred.email ? { email: cred.email } : {}),
      };
      continue;
    }
    if (cred.type === "token") {
      store.profiles[profileId] = {
        type: "token",
        provider: cred.provider ?? provider,
        token: cred.token,
        ...(typeof cred.expires === "number" ? { expires: cred.expires } : {}),
        ...(cred.email ? { email: cred.email } : {}),
      };
      continue;
    }
    // The legacy file predates sign-ins held on a computer, and its reader drops any (`parseCredentialEntry`).
    if (cred.type !== "oauth") {
      continue;
    }
    store.profiles[profileId] = {
      type: "oauth",
      provider: cred.provider ?? provider,
      access: cred.access,
      refresh: cred.refresh,
      expires: cred.expires,
      ...(cred.enterpriseUrl ? { enterpriseUrl: cred.enterpriseUrl } : {}),
      ...(cred.projectId ? { projectId: cred.projectId } : {}),
      ...(cred.accountId ? { accountId: cred.accountId } : {}),
      ...(cred.email ? { email: cred.email } : {}),
    };
  }
}

export type AuthStoreFileRead =
  | { kind: "absent" }
  | { kind: "ok"; raw: unknown }
  | { kind: "unreadable"; code: string; message: string };

/**
 * Read the auth store file, distinguishing the three cases that the old
 * `loadJsonFile` collapsed into a single `undefined`:
 *   - ENOENT          -> "absent"      (genuinely no file: a fresh install)
 *   - EACCES / EISDIR -> "unreadable"  (present but the process cannot read it)
 *   - invalid / empty -> "unreadable"  (present but not parseable JSON)
 *
 * The distinction is the whole point of the fail-safe: a present-but-unreadable
 * file must NEVER be treated as "no credentials" (that silently wipes every
 * provider) and must NEVER be overwritten with an empty store. Only a truly
 * absent file collapses to an empty store.
 */
export function readAuthStoreFileStrict(authPath: string): AuthStoreFileRead {
  let text: string;
  try {
    text = fs.readFileSync(authPath, "utf8");
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e?.code === "ENOENT") {
      return { kind: "absent" };
    }
    return { kind: "unreadable", code: e?.code ?? "EUNKNOWN", message: e?.message ?? String(err) };
  }
  try {
    return { kind: "ok", raw: JSON.parse(text) };
  } catch (err) {
    // A present file we cannot parse (corruption, a torn write, 0 bytes) is a
    // hard error, not an empty store. saveJsonFileAtomic never produces partial
    // content, so this is real damage -- preserve it for repair, don't blank it.
    return {
      kind: "unreadable",
      code: "EJSONPARSE",
      message: err instanceof Error ? err.message : "invalid JSON",
    };
  }
}

/**
 * The profiles a raw store file holds whose key only references an environment
 * variable, which every load drops (parseCredentialEntry): each by provider and
 * variable, names only, never a value. A reference whose id is not a
 * variable's name (a pasted key, say) is dropped all the same but never named,
 * since the name reaches the re-add notice's prompt.
 */
export function environmentReferenceProfilesIn(raw: unknown): Array<{ provider: string; name: string }> {
  const record = normalizeLegacyAuthProfileStore(raw) as { profiles?: unknown } | null | undefined;
  const profiles = record && typeof record === "object" ? record.profiles : undefined;
  if (!profiles || typeof profiles !== "object") {
    return [];
  }
  return Object.values(profiles as Record<string, unknown>).flatMap((value) => {
    if (!value || typeof value !== "object") {
      return [];
    }
    const entry = normalizeRawCredentialEntry(value as Record<string, unknown>);
    const name = environmentReferenceOf(entry);
    const provider = typeof entry.provider === "string" ? entry.provider.trim() : "";
    return name && isValidEnvSecretRefId(name) && provider ? [{ provider, name }] : [];
  });
}

/**
 * The environment-reference profiles the main store's file still holds: the
 * boot reads them before anything saves the store, which leaves them out
 * (gateway/provider-readd-env-keys.ts).
 */
export function readEnvironmentReferenceProfiles(): Array<{ provider: string; name: string }> {
  const read = readAuthStoreFileStrict(resolveAuthStorePath());
  return read.kind === "ok" ? environmentReferenceProfilesIn(read.raw) : [];
}

type CanonicalStoreState =
  | { status: "absent" }
  | { status: "empty" }
  | { status: "ok"; store: AuthProfileStore }
  | { status: "unreadable"; code: string; message: string };

function loadCanonicalStoreState(authPath: string): CanonicalStoreState {
  const read = readAuthStoreFileStrict(authPath);
  if (read.kind === "absent") {
    return { status: "absent" };
  }
  if (read.kind === "unreadable") {
    return { status: "unreadable", code: read.code, message: read.message };
  }
  const store = coerceAuthStore(read.raw);
  // `empty` = present, valid JSON, but not a usable store shape (e.g. the legacy
  // auth.json layout). It keeps the prior fall-through to the legacy/empty path;
  // only `unreadable` triggers the fail-safe.
  return store ? { status: "ok", store } : { status: "empty" };
}

/**
 * Resolve which physical store owns a profile visible to a runtime agent.
 *
 * Legacy per-agent mode merges the main store underneath an agent-local store.
 * A local same-id profile wins; otherwise the profile is owned by main. This
 * prevents a main-store refresh from crossing into a local override while still
 * reaching runs that inherited the main profile.
 */
export function resolveAuthProfileStoreIdentityForProfile(agentDir: string | undefined, profileId: string): string {
  const requestedIdentity = resolveAuthProfileStoreIdentity(agentDir);
  const mainIdentity = resolveAuthProfileStoreIdentity(undefined);
  if (!agentDir || requestedIdentity === mainIdentity) {
    return requestedIdentity;
  }

  const localState = loadCanonicalStoreState(resolveAuthStorePath(agentDir));
  if (localState.status === "unreadable") {
    // Fail closed: never inject a main-store secret across an unreadable local
    // store whose override state cannot be established.
    return requestedIdentity;
  }
  if (localState.status === "ok" && localState.store.profiles[profileId]) {
    return requestedIdentity;
  }
  return mainIdentity;
}

const AUTH_STORE_ERROR_LOG_THROTTLE_MS = 60_000;

export type AuthStoreLoadError = { path: string; code: string; message: string };
type AuthStoreLoadErrorRecord = AuthStoreLoadError & { at: number };

const AUTH_STORE_LOAD_ERRORS_KEY = Symbol.for("player-one.auth-profiles.load-errors");

/**
 * Most-recent unreadable-file error per auth-store path. Set whenever a load hits
 * a present-but-unreadable file (so the load can return an empty store WITHOUT a
 * crash) and cleared on the next successful load. Held on a `Symbol.for` slot so
 * plugin-sdk and gateway module graphs share the same state. The dispatch resolver
 * and provider add-ons read it to surface the real (file/permission) cause instead
 * of treating a damaged store as an empty credential set.
 */
const authStoreLoadErrors = resolveGlobalSingleton<Map<string, AuthStoreLoadErrorRecord>>(
  AUTH_STORE_LOAD_ERRORS_KEY,
  () => new Map<string, AuthStoreLoadErrorRecord>(),
);

function recordAuthStoreLoadError(authPath: string, info: { code: string; message: string }): void {
  const previous = authStoreLoadErrors.get(authPath);
  const now = Date.now();
  authStoreLoadErrors.set(authPath, {
    path: authPath,
    code: info.code,
    message: info.message,
    at: now,
  });
  // Every message dispatch loads the store, so throttle the loud log.
  if (!previous || now - previous.at > AUTH_STORE_ERROR_LOG_THROTTLE_MS) {
    log.error(
      "auth store is present but UNREADABLE; refusing to serve an empty credential set (every provider would look like it has no API key). The file was left untouched -- fix it (ownership/permissions or corruption) and reload.",
      { path: authPath, code: info.code, detail: info.message },
    );
  }
}

function clearAuthStoreLoadError(authPath: string): void {
  if (authStoreLoadErrors.delete(authPath)) {
    log.info("auth store is readable again", { path: authPath });
  }
}

/**
 * The current unreadable-file error for an agent's auth store, if the most recent
 * load could not read it. Undefined when the store loaded cleanly (or is simply
 * absent). Used by the credential resolver and provider add-ons to distinguish a
 * damaged store from an empty one.
 */
export function getAuthStoreLoadError(agentDir?: string): AuthStoreLoadError | undefined {
  const entry = authStoreLoadErrors.get(resolveAuthStorePath(agentDir));
  if (!entry) {
    return undefined;
  }
  return { path: entry.path, code: entry.code, message: entry.message };
}

/** Persist a reference-only repair without exposing an unlocked read/write gap. */
export async function repairAuthProfileStoreReferences(params: { agentDir?: string } = {}): Promise<boolean | null> {
  const authPath = resolveAuthStorePath(params.agentDir);
  try {
    return await withAuthProfileStoreLock({
      agentDir: params.agentDir,
      task: async () => {
        const state = loadCanonicalStoreState(authPath);
        if (state.status === "unreadable") {
          recordAuthStoreLoadError(authPath, state);
          log.warn("refusing to repair references in an unreadable auth store", {
            path: authPath,
            code: state.code,
          });
          return null;
        }
        clearAuthStoreLoadError(authPath);
        if (state.status !== "ok") {
          return false;
        }
        const changed = reconcileAuthProfileStoreReferences(state.store);
        if (changed) {
          saveAuthProfileStore(state.store, params.agentDir);
        }
        return changed;
      },
    });
  } catch {
    return null;
  }
}

function shouldLogAuthStoreTiming(): boolean {
  return process.env.PLAYER_ONE_DEBUG_INGRESS_TIMING === "1";
}

function syncExternalCliCredentialsTimed(
  store: AuthProfileStore,
  options?: Parameters<typeof syncExternalCliCredentials>[1],
): boolean {
  if (!shouldLogAuthStoreTiming()) {
    return syncExternalCliCredentials(store, options);
  }
  const startMs = Date.now();
  const mutated = syncExternalCliCredentials(store, options);
  const elapsedMs = Date.now() - startMs;
  // This stage runs on every credential resolution, not once per inbound
  // message: each resolution reloads the store, and the read-only overlay load
  // bypasses the store cache by design. It is also a no-op almost every time,
  // because the CLI readers are TTL-cached. An info line per run therefore
  // reports "the store was read again" once a second, and on 2026-09-06 that
  // was 43 per cent of mai's journal, every line elapsedMs=0 mutated=false.
  // Report at info when the stage has something to say -- it changed the store,
  // or it was slow enough to explain a delay -- and keep the rest at debug for a
  // profiler that wants every sample.
  const line = `auth-store stage=external-cli-sync elapsedMs=${elapsedMs} mutated=${mutated}`;
  if (mutated || elapsedMs >= AUTH_STORE_STAGE_SLOW_MS) {
    log.info(line);
  } else {
    log.debug(line);
  }
  return mutated;
}

export function loadAuthProfileStore(options?: { mode?: AuthProfileStoreLoadMode }): AuthProfileStore {
  const syncExternalCli = shouldSyncExternalCliCredentials(options);
  const authPath = resolveAuthStorePath();
  const state = loadCanonicalStoreState(authPath);
  if (state.status === "unreadable") {
    recordAuthStoreLoadError(authPath, state);
    // Present but unreadable: do NOT serve a persisted empty store (it silently
    // wipes every credential) and do NOT write anything back over the file.
    // Return an empty store so non-dispatch callers don't crash; the credential
    // resolver checks getAuthStoreLoadError() and surfaces the real cause.
    return { version: AUTH_STORE_VERSION, profiles: {} };
  }
  clearAuthStoreLoadError(authPath);
  if (state.status === "ok") {
    const asStore = state.store;
    // Keep external CLI credentials visible in memory. Persistence is performed
    // only by a caller already holding the auth-store transaction lock.
    if (syncExternalCli) {
      syncExternalCliCredentialsTimed(asStore);
    }
    reconcileAuthProfileStoreReferences(asStore);
    return asStore;
  }
  const legacyRaw = loadJsonFile(resolveLegacyAuthStorePath());
  const legacy = coerceLegacyStore(legacyRaw);
  if (legacy) {
    const store: AuthProfileStore = {
      version: AUTH_STORE_VERSION,
      profiles: {},
    };
    applyLegacyStore(store, legacy);
    if (syncExternalCli) {
      syncExternalCliCredentialsTimed(store);
    }
    reconcileAuthProfileStoreReferences(store);
    return store;
  }

  const store: AuthProfileStore = { version: AUTH_STORE_VERSION, profiles: {} };
  if (syncExternalCli) {
    syncExternalCliCredentialsTimed(store);
  }
  reconcileAuthProfileStoreReferences(store);
  return store;
}

function loadAuthProfileStoreForAgentDetailed(
  agentDir?: string,
  options?: LoadAuthProfileStoreOptions,
  internal?: { forMutation?: boolean },
): AuthProfileStoreLoadResult {
  const readOnly = options?.readOnly === true;
  const forMutation = internal?.forMutation === true;
  const syncExternalCli = shouldSyncExternalCliCredentials(options);
  const authPath = resolveAuthStorePath(agentDir);
  if (!forMutation && !readOnly && syncExternalCli) {
    const cached = readCachedAuthProfileStore(authPath, readAuthStoreMtimeMs(authPath));
    if (cached) {
      return { store: cached, persistOnMutation: false };
    }
  }
  const state = loadCanonicalStoreState(authPath);
  if (state.status === "unreadable") {
    recordAuthStoreLoadError(authPath, state);
    // Present but unreadable: never write an empty store back over it and never
    // cache the empty result (a transient read error must not poison the cache or
    // destroy the file). Return empty; the resolver reports the real cause.
    return {
      store: { version: AUTH_STORE_VERSION, profiles: {} },
      persistOnMutation: false,
    };
  }
  clearAuthStoreLoadError(authPath);
  if (state.status === "ok") {
    const asStore = state.store;
    let healed = false;
    let healedEvent: StoreHealEvent | undefined;
    // Detect a legacy fixed-payload rewrite (arcFormat stripped while sidecar
    // exists) BEFORE external CLI sync and reference reconciliation, so restored
    // tombstones block CLI resurrection and restored machine sign-ins keep their
    // agent-use switches.
    if (asStore.arcFormat === undefined) {
      const sidecar = readAuthStoreSidecar(authPath);
      if (sidecar) {
        const rewrittenAt = readAuthStoreMtimeMs(authPath) ?? undefined;
        const result = healStrippedStoreFromSidecar(asStore, sidecar, Date.now(), rewrittenAt);
        healed = result.healed;
        healedEvent = result.event;
        if (!forMutation && healed && noteReadOnlyStripDetected(sidecar.savedAt)) {
          log.warn(
            "evt=auth_store_strip_detected_on_read (read-only load healed in memory; next locked write persists recovery)",
          );
        }
      }
    }
    // Loads are disk-read-only. A locked mutation may persist the same in-memory
    // CLI reconciliation and sidecar heal after it has reloaded the canonical file.
    const synced = syncExternalCli ? syncExternalCliCredentialsTimed(asStore, { log: !readOnly }) : false;
    reconcileAuthProfileStoreReferences(asStore);
    if (!forMutation && !readOnly && !healed) {
      writeCachedAuthProfileStore(authPath, readAuthStoreMtimeMs(authPath), asStore);
    }
    return {
      store: asStore,
      persistOnMutation: synced || (forMutation && healed),
      ...(forMutation && healedEvent ? { healedEvent } : {}),
    };
  }

  // Fallback: expose main-agent credentials when a subagent has no local store.
  // A locked mutation persists the inherited snapshot before changing it.
  if (agentDir && !readOnly) {
    const mainAuthPath = resolveAuthStorePath(); // without agentDir = main
    const mainRaw = loadJsonFile(mainAuthPath);
    const mainStore = coerceAuthStore(mainRaw);
    if (mainStore && Object.keys(mainStore.profiles).length > 0) {
      reconcileAuthProfileStoreReferences(mainStore);
      return {
        store: mainStore,
        persistOnMutation: true,
        inheritedFromMain: true,
      };
    }
  }

  const legacyRaw = loadJsonFile(resolveLegacyAuthStorePath(agentDir));
  const legacy = coerceLegacyStore(legacyRaw);
  const store: AuthProfileStore = {
    version: AUTH_STORE_VERSION,
    profiles: {},
  };
  if (legacy) {
    applyLegacyStore(store, legacy);
  }

  const mergedOAuth = mergeOAuthFileIntoStore(store);
  // Keep external CLI credentials visible in runtime even during read-only loads.
  const syncedCli = syncExternalCli ? syncExternalCliCredentialsTimed(store, { log: !readOnly }) : false;
  reconcileAuthProfileStoreReferences(store);
  const forceReadOnly = process.env.PLAYER_ONE_AUTH_STORE_READONLY === "1";
  const persistOnMutation = !forceReadOnly && (legacy !== null || mergedOAuth || syncedCli);

  if (!forMutation && !readOnly) {
    writeCachedAuthProfileStore(authPath, readAuthStoreMtimeMs(authPath), store);
  }
  return {
    store,
    persistOnMutation,
    // PR #368: delete legacy auth.json only after the locked atomic save.
    ...(persistOnMutation && legacy !== null ? { legacyPathToDelete: resolveLegacyAuthStorePath(agentDir) } : {}),
  };
}

export function loadAuthProfileStoreForAgent(
  agentDir?: string,
  options?: LoadAuthProfileStoreOptions,
): AuthProfileStore {
  return loadAuthProfileStoreForAgentDetailed(agentDir, options).store;
}

export function loadAuthProfileStoreForRuntime(
  agentDir?: string,
  options?: LoadAuthProfileStoreOptions,
): AuthProfileStore {
  const store = loadAuthProfileStoreForAgent(agentDir, options);
  const authPath = resolveAuthStorePath(agentDir);
  const mainAuthPath = resolveAuthStorePath();
  if (!agentDir || authPath === mainAuthPath) {
    return store;
  }

  const mainStore = loadAuthProfileStoreForAgent(undefined, options);
  return mergeAuthProfileStores(mainStore, store);
}

export function loadAuthProfileStoreForSecretsRuntime(agentDir?: string): AuthProfileStore {
  return loadAuthProfileStoreForRuntime(agentDir, { readOnly: true, allowKeychainPrompt: false });
}

export function ensureAuthProfileStore(
  agentDir?: string,
  options?: { allowKeychainPrompt?: boolean },
): AuthProfileStore {
  if (!readScope) {
    return loadEnsuredAuthProfileStore(agentDir, options);
  }
  const key = readScopeKey(agentDir);
  const held = readScope.stores.get(key);
  if (held) {
    return held;
  }
  const store = loadEnsuredAuthProfileStore(agentDir, options);
  readScope.stores.set(key, store);
  return store;
}

let ensuredStoreLoads = 0;

/**
 * How many stores `ensureAuthProfileStore` has loaded in this process: a read scope's later readers are not loads.
 * For the tests that hold a piece of work to a fixed number of loads, however many rows it judges.
 */
export function ensuredAuthProfileStoreLoadCount(): number {
  return ensuredStoreLoads;
}

function loadEnsuredAuthProfileStore(agentDir?: string, options?: { allowKeychainPrompt?: boolean }): AuthProfileStore {
  ensuredStoreLoads += 1;
  const runtimeStore = resolveRuntimeAuthProfileStore(agentDir);
  if (runtimeStore) {
    // The secrets-runtime snapshot is frozen at activation and provides RESOLVED
    // credentials. But usageStats (cooldown / failover-backoff / disabled windows)
    // and operatorDisabled (the account disable, rulings 19/21) are volatile
    // state written straight to disk, bypassing the snapshot -- reading them off
    // the snapshot yields stale values: selection keeps dispatching to a benched
    // or operator-disabled account, and a CLEARED disable keeps reporting
    // disabled. Overlay the freshest copies (mtime-cached disk read) so every
    // reader tracks live availability state; credentials still come from the
    // resolved snapshot. Neither key carries secrets, so this is safe.
    overlayFreshAvailabilityState(runtimeStore, agentDir, options);
    // After the overlay, which takes the account-use maps from disk: an agent's own store not yet marked by the
    // account-use upgrade answers this read with the upgrade's records, as a read from disk does.
    overlayAgentStoreUpgrade(runtimeStore, agentDir, options);
    return runtimeStore;
  }

  const store = loadAuthProfileStoreForAgent(agentDir, options);
  const authPath = resolveAuthStorePath(agentDir);
  const mainAuthPath = resolveAuthStorePath();
  if (!agentDir || authPath === mainAuthPath) {
    return store;
  }

  withAgentStoreUpgrade(agentDir, store);
  const mainStore = loadAuthProfileStoreForAgent(undefined, options);
  const merged = mergeAuthProfileStores(mainStore, store);

  return merged;
}

/**
 * Called with an agent's own credential store (never the main one) when a read finds it without the account-use
 * upgrade's mark (`accountUseSince`). Set once at boot by the gateway; absent, nothing is done. The hook may record in
 * the store in hand, which is this read's copy, and persists through the locked writer itself.
 */
export type UnmarkedAgentStoreHook = (params: { agentDir: string; store: AuthProfileStore }) => void;

let unmarkedAgentStoreHook: UnmarkedAgentStoreHook | undefined;

export function setUnmarkedAgentStoreHook(hook?: UnmarkedAgentStoreHook): void {
  unmarkedAgentStoreHook = hook;
}

/**
 * On a store served from the secrets runtime's snapshot for an agent (per-agent stores only): when that agent's own file
 * is not yet marked by the account-use upgrade, the hook records a copy of it and its records for the agent's own
 * accounts are laid over the served store where nothing is set. A no-op without the hook or for the main store.
 */
function overlayAgentStoreUpgrade(
  target: AuthProfileStore,
  agentDir: string | undefined,
  options?: { allowKeychainPrompt?: boolean },
): void {
  if (!agentDir || !unmarkedAgentStoreHook || resolveAuthStorePath(agentDir) === resolveAuthStorePath()) {
    return;
  }
  try {
    const own = loadAuthProfileStoreForAgent(agentDir, options);
    if (own.accountUseSince !== undefined) {
      return;
    }
    const copy = structuredClone(own);
    withAgentStoreUpgrade(agentDir, copy);
    for (const key of ACCOUNT_USE_STORE_KEY_LIST) {
      for (const profileId of Object.keys(copy.profiles ?? {})) {
        const setting = copy[key]?.[profileId];
        if (setting && !target[key]?.[profileId]) {
          target[key] = { ...target[key], [profileId]: setting };
        }
      }
    }
  } catch (err) {
    log.warn("account-use upgrade of an agent store failed on read", { error: String(err) });
  }
}

/**
 * An agent's own store (per-agent stores only) the account-use upgrade has not marked yet, read from disk or from the
 * secrets runtime's frozen snapshot: the hook answers for this read's copy and records the file once
 * (`account-use-upgrade.ts` `upgradeAgentStoreOnFirstRead`). Returns the store it was given.
 */
function withAgentStoreUpgrade(agentDir: string, store: AuthProfileStore): AuthProfileStore {
  if (store.accountUseSince === undefined && unmarkedAgentStoreHook) {
    try {
      unmarkedAgentStoreHook({ agentDir, store });
    } catch (err) {
      log.warn("account-use upgrade of an agent store failed on read", { error: String(err) });
    }
  }
  return store;
}

/**
 * Overlay the live volatile availability state (`usageStats` cooldown
 * bookkeeping and `operatorDisabled`, the account disable) from disk onto a
 * store served from the frozen secrets-runtime snapshot, so state written
 * after the snapshot was activated -- a new cooldown, a set OR cleared
 * operator disable -- is visible to selection. Mirrors the disk read path's
 * main+per-agent merge so the overlaid state matches what a non-snapshot read
 * would produce. If the disk read fails or the store is currently unreadable,
 * keep the snapshot's values rather than blanking them.
 */
/** The account facts a provider's reads refresh on a credential's metadata while the runtime runs. */
const REFRESHED_ACCOUNT_FACT_KEYS: readonly string[] = [PAID_EXTRA_METADATA_KEY, COPILOT_MODELS_METADATA_KEY];

/**
 * Whether two copies of a profile hold the same secret: the same Vault reference, or the same inline value where
 * neither has one. Compared in memory only; nothing here is logged.
 */
function isSameCredential(a: AuthProfileCredential, b: AuthProfileCredential): boolean {
  if (a.type !== b.type || a.provider !== b.provider) {
    return false;
  }
  const [refA, refB] = [coerceSecretRef(storedSecretRefOf(a)), coerceSecretRef(storedSecretRefOf(b))];
  if (refA || refB) {
    return Boolean(
      refA && refB && refA.source === refB.source && refA.provider === refB.provider && refA.id === refB.id,
    );
  }
  const inline = inlineSecretOf(a);
  return typeof inline === "string" && inline.length > 0 && inline === inlineSecretOf(b);
}

/** A credential's own value where it holds one inline (a refresh token for a sign-in). */
function inlineSecretOf(entry: AuthProfileCredential): string | undefined {
  switch (entry.type) {
    case "api_key":
      return entry.key; // secret-scan-ok: a typed field, compared in memory and never logged
    case "token":
      return entry.token; // secret-scan-ok: a typed field, compared in memory and never logged
    case "oauth":
      return entry.refresh; // secret-scan-ok: a typed field, compared in memory and never logged
    case "machine":
      return undefined;
  }
}

/**
 * The live store the overlay reads its availability state from: the read-only load, served again while every file
 * it can read (the requested store, the main store, their legacy files and the OAuth file) is unchanged, so a
 * resolution no longer parses the file each time. A file that cannot be checked, or changed in the last second
 * (fileChangeStamp), is read every time. Undefined when the store cannot be read: the overlay then keeps the
 * snapshot's values, as it always did.
 */
function readFreshAvailabilityStore(
  agentDir: string | undefined,
  options?: { allowKeychainPrompt?: boolean },
): AuthProfileStore | undefined {
  const allowKeychainPrompt = options?.allowKeychainPrompt ?? false;
  const paths = [
    resolveAuthStorePath(agentDir),
    resolveAuthStorePath(),
    resolveLegacyAuthStorePath(agentDir),
    resolveLegacyAuthStorePath(),
    resolveOAuthPath(),
  ];
  const stamps = paths.map((filePath) => fileChangeStamp(filePath));
  const trusted = stamps.every((stamp) => stamp !== undefined);
  const stamp = paths.map((filePath, index) => `${filePath}=${stamps[index]}`).join("|");
  const cacheKey = paths[0];
  const cached = trusted ? freshAvailabilityCache.get(cacheKey) : undefined;
  // A load elsewhere that found the file unreadable since is re-checked here, as the uncached read always did.
  if (cached && cached.stamp === stamp && !getAuthStoreLoadError(agentDir) && !getAuthStoreLoadError(undefined)) {
    return cached.store;
  }
  const fresh = loadAuthProfileStoreForRuntime(agentDir, {
    readOnly: true,
    allowKeychainPrompt,
    // Only the availability state is read off this load, and the external CLI
    // reconciliation writes none of it, so the sync would only mutate a store
    // the overlay copies from. The other hot read-only callers load this way too.
    mode: "canonical-no-external-sync",
  });
  if (getAuthStoreLoadError(agentDir) || getAuthStoreLoadError(undefined)) {
    freshAvailabilityCache.delete(cacheKey);
    return undefined;
  }
  if (!trusted) {
    freshAvailabilityCache.delete(cacheKey);
  } else {
    // Stamped before the read: a write while reading changes the stamp, so the next overlay reads again.
    freshAvailabilityCache.set(cacheKey, { stamp, store: fresh });
  }
  return fresh;
}

function overlayFreshAvailabilityState(
  target: AuthProfileStore,
  agentDir: string | undefined,
  options?: { allowKeychainPrompt?: boolean },
): void {
  try {
    const fresh = readFreshAvailabilityStore(agentDir, options);
    if (!fresh) {
      return;
    }
    // Copies: the fresh load is cached and shared by later overlays, and a caller may change the store it is given.
    target.usageStats = structuredClone(fresh.usageStats);
    target.operatorDisabled = structuredClone(fresh.operatorDisabled);
    // The account's place is changed from a page and a tool while the runtime
    // runs; the frozen snapshot must not keep answering with the old one.
    target.accountPlace = structuredClone(fresh.accountPlace);
    target.accountKindPlaces = structuredClone(fresh.accountKindPlaces);
    target.accountYes = structuredClone(fresh.accountYes);
    target.accountYesSince = fresh.accountYesSince;
    // The agent-use switch is changed from a page and a tool while the runtime runs, as the place is.
    target.agentUse = structuredClone(fresh.agentUse);
    // "Use in Arc" and the other account-use switches, likewise: turning one off must stop the next turn.
    target.arcUse = structuredClone(fresh.arcUse);
    target.unattendedUse = structuredClone(fresh.unattendedUse);
    target.othersUse = structuredClone(fresh.othersUse);
    target.accountUseSince = fresh.accountUseSince;
    // Owner-set router/custom billing changes from Admin -> Accounts while the runtime runs.
    target.ownerBilling = structuredClone(fresh.ownerBilling);
    // An account's facts its provider's reads refresh while the runtime runs (GitHub Copilot's paid extra and the
    // models its plan is served); the frozen snapshot must not keep the facts read at activation. Only those facts,
    // and only while the account on disk is the snapshot's own credential: a different token reconnected under the
    // same label keeps the snapshot's facts until the runtime takes the new credential up (review of lane O).
    for (const [profileId, credential] of Object.entries(target.profiles)) {
      const freshCredential = fresh.profiles[profileId]; // secret-scan-ok: a typed runtime value, not a literal
      if (!freshCredential || !isSameCredential(credential, freshCredential)) {
        continue;
      }
      const facts = Object.fromEntries(
        REFRESHED_ACCOUNT_FACT_KEYS.flatMap((key) => {
          const value = freshCredential.metadata?.[key];
          return typeof value === "string" || typeof value === "boolean" ? [[key, value]] : [];
        }),
      );
      if (Object.keys(facts).length > 0) {
        target.profiles[profileId] = { ...credential, metadata: { ...credential.metadata, ...facts } };
      }
    }
  } catch {
    // Keep the snapshot's values on any read failure -- never blank cooldowns
    // or resurrect/drop a disable from a failed read.
  }
}

function prepareAuthProfileStoreSave(
  store: AuthProfileStore,
  agentDir?: string,
): { authPath: string; payload: AuthProfileStore } {
  reconcileAuthProfileStoreReferences(store);
  const authPath = resolveAuthStorePath(agentDir);
  const profiles = Object.fromEntries(
    Object.entries(store.profiles).map(([profileId, credential]) => {
      if (credential.type === "api_key" && credential.keyRef && credential.key !== undefined) {
        const sanitized = { ...credential } as Record<string, unknown>;
        delete sanitized.key;
        return [profileId, sanitized];
      }
      if (credential.type === "token" && credential.tokenRef && credential.token !== undefined) {
        const sanitized = { ...credential } as Record<string, unknown>;
        delete sanitized.token;
        return [profileId, sanitized];
      }
      if (credential.type === "oauth" && credential.oauthRef) {
        const sanitized = { ...credential } as Record<string, unknown>;
        for (const field of [
          "access",
          "refresh",
          "clientSecret",
          "idToken",
          "id_token",
          "accessToken",
          "access_token",
          "refreshToken",
          "refresh_token",
        ]) {
          delete sanitized[field];
        }
        return [profileId, sanitized];
      }
      return [profileId, credential];
    }),
  ) as AuthProfileStore["profiles"];
  const payload = {
    ...collectForeignStoreKeys(store),
    version: AUTH_STORE_VERSION,
    arcFormat: AUTH_STORE_ARC_FORMAT,
    profiles,
    order: store.order ?? undefined,
    lastGood: store.lastGood ?? undefined,
    usageStats: coerceUsageStats(store.usageStats) ?? undefined,
    operatorDisabled: store.operatorDisabled ?? undefined,
    accountPlace: store.accountPlace ?? undefined,
    accountKindPlaces: store.accountKindPlaces ?? undefined,
    accountYes: store.accountYes ?? undefined,
    accountYesSince: store.accountYesSince ?? undefined,
    agentUse: store.agentUse ?? undefined,
    arcUse: store.arcUse ?? undefined,
    unattendedUse: store.unattendedUse ?? undefined,
    othersUse: store.othersUse ?? undefined,
    accountUseSince: store.accountUseSince ?? undefined,
    ownerBilling: store.ownerBilling ?? undefined,
  } satisfies AuthProfileStore;
  return { authPath, payload };
}

function finalizeAuthProfileStoreSave(authPath: string, mtimeMs: number | null, payload: AuthProfileStore): void {
  writeCachedAuthProfileStore(authPath, mtimeMs, payload);
  authProfileStoreGeneration.generation += 1;
  // A save inside an open read scope: later readers in it load the saved store, never the one held before it.
  readScope?.stores.clear();
}

export function saveAuthProfileStore(store: AuthProfileStore, agentDir?: string): void {
  const { authPath, payload } = prepareAuthProfileStoreSave(store, agentDir);
  const saved = writeAuthStoreWithSidecarSync(authPath, payload);
  finalizeAuthProfileStoreSave(authPath, readAuthStoreMtimeMs(authPath), saved);
}

/** Off-loop atomic save for locked async writers (`updateAuthProfileStoreWithLock`). */
export async function saveAuthProfileStoreAsync(store: AuthProfileStore, agentDir?: string): Promise<void> {
  const { authPath, payload } = prepareAuthProfileStoreSave(store, agentDir);
  const saved = await writeAuthStoreWithSidecarAsync(authPath, payload);
  finalizeAuthProfileStoreSave(authPath, await readAuthStoreMtimeMsAsync(authPath), saved);
}
