import { readFileSync } from "node:fs";
import { playerOneStatePath } from "../../canon/paths.js";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import { writeJsonAtomic } from "../../infra/json-files.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { BUNDLED_PLUGIN_METADATA } from "../../plugins/bundled-plugin-metadata.js";
import type { DiscoveredRouterModelRaw } from "./router-provider.types.js";

/**
 * Each account's own model list, for a router that answers `/v1/models` per client key
 * (`providerRouter.<id>.perKeyModels`, T-1207 step 4). A key lists only what its plan lets it call, so the router's
 * rows are the union of its accounts' lists, and a model goes only to an account whose list carries it.
 *
 * The last good list of each account is kept in `<stateDir>/router-model-lists.json` across restarts, so a restart
 * offers what the router last served rather than the catalogue's fixed rows. Leaf module: account choice
 * (`auth-profiles/order.ts`) reads it, so it imports nothing from discovery.
 */

const log = createSubsystemLogger("providers-account-lists");

const FILE_NAME = "router-model-lists.json";

export type AccountModelList = {
  models: ModelDefinitionConfig[];
  rawModels?: DiscoveredRouterModelRaw[];
  fetchedAt: number;
};

type ProviderLists = Map<string, AccountModelList>;

const lists = new Map<string, ProviderLists>();
let loaded = false;
let filePathOverride: string | undefined;

function filePath(): string | undefined {
  if (filePathOverride) {
    return filePathOverride;
  }
  // Tests keep the lists in memory unless they name a file; no test writes the real state directory.
  return process.env.VITEST ? undefined : playerOneStatePath(FILE_NAME);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeProviderKey(providerId: string): string {
  return providerId.trim().toLowerCase();
}

function parseModels(value: unknown): ModelDefinitionConfig[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const rows = value.filter(
    (row): row is ModelDefinitionConfig => isObject(row) && typeof row.id === "string" && row.id.trim() !== "",
  );
  return rows;
}

function parseRawModels(value: unknown): DiscoveredRouterModelRaw[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter(
    (row): row is DiscoveredRouterModelRaw => isObject(row) && typeof row.id === "string" && row.id.trim() !== "",
  );
}

/** The file as written by this module; anything hand-edited or half-written reads as no list. */
export function parseAccountListsFile(value: unknown): Map<string, ProviderLists> {
  const out = new Map<string, ProviderLists>();
  if (!isObject(value) || value.version !== 1 || !isObject(value.providers)) {
    return out;
  }
  for (const [providerId, accounts] of Object.entries(value.providers)) {
    const normalizedProvider = normalizeProviderKey(providerId);
    if (!normalizedProvider || !isObject(accounts)) {
      continue;
    }
    const byAccount: ProviderLists = out.get(normalizedProvider) ?? new Map();
    for (const [profileId, entry] of Object.entries(accounts)) {
      if (!isObject(entry) || typeof entry.fetchedAt !== "number") {
        continue;
      }
      const models = parseModels(entry.models);
      if (!models) {
        continue;
      }
      const rawModels = parseRawModels(entry.rawModels);
      byAccount.set(profileId, { models, ...(rawModels ? { rawModels } : {}), fetchedAt: entry.fetchedAt });
    }
    if (byAccount.size > 0) {
      out.set(normalizedProvider, byAccount);
    }
  }
  return out;
}

function ensureLoaded(): void {
  if (loaded) {
    return;
  }
  loaded = true;
  const file = filePath();
  if (!file) {
    return;
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return;
  }
  try {
    for (const [providerId, byAccount] of parseAccountListsFile(JSON.parse(text))) {
      lists.set(providerId, byAccount);
    }
  } catch {
    log.warn(`ignoring an unreadable ${FILE_NAME}`);
  }
}

function serialize(): unknown {
  const providers: Record<string, Record<string, AccountModelList>> = {};
  for (const [providerId, byAccount] of lists) {
    providers[providerId] = Object.fromEntries(byAccount);
  }
  return { version: 1, providers };
}

let writeChain: Promise<void> = Promise.resolve();

function persist(): Promise<void> {
  const target = filePath();
  if (!target) {
    return writeChain;
  }
  const snapshot = serialize();
  writeChain = writeChain
    .then(() => writeJsonAtomic(target, snapshot, { trailingNewline: true }))
    .catch((error: unknown) => {
      log.warn(`could not keep the router model lists: ${String(error)}`);
    });
  return writeChain;
}

/** Records one account's good list (kept across restarts). */
export function recordAccountModelList(providerId: string, profileId: string, list: AccountModelList): Promise<void> {
  ensureLoaded();
  const key = normalizeProviderKey(providerId);
  const byAccount = lists.get(key) ?? new Map<string, AccountModelList>();
  byAccount.set(profileId, list);
  lists.set(key, byAccount);
  return persist();
}

/** Drops the lists of accounts the provider no longer has (or all of them when `keep` is empty). */
export function retainAccountModelLists(providerId: string, keep: ReadonlySet<string>): Promise<void> | undefined {
  ensureLoaded();
  const key = normalizeProviderKey(providerId);
  const byAccount = lists.get(key);
  if (!byAccount) {
    return undefined;
  }
  let changed = false;
  for (const profileId of byAccount.keys()) {
    if (!keep.has(profileId)) {
      byAccount.delete(profileId);
      changed = true;
    }
  }
  if (byAccount.size === 0) {
    lists.delete(key);
  }
  return changed ? persist() : undefined;
}

/** Forgets every account list of a provider (deleted, or moved to another endpoint). */
export function forgetAccountModelLists(providerId: string): Promise<void> | undefined {
  ensureLoaded();
  return lists.delete(normalizeProviderKey(providerId)) ? persist() : undefined;
}

function matchingAccountLists(providerId: string, profileIds?: ReadonlySet<string>): AccountModelList[] {
  ensureLoaded();
  const byAccount = lists.get(normalizeProviderKey(providerId));
  if (!byAccount || byAccount.size === 0) {
    return [];
  }
  if (!profileIds) {
    return [...byAccount.values()];
  }
  const matched: AccountModelList[] = [];
  for (const [profileId, list] of byAccount) {
    if (profileIds.has(profileId)) {
      matched.push(list);
    }
  }
  return matched;
}

/**
 * Whether the provider has at least one recorded per-account live model list (in memory or persisted across restarts),
 * optionally scoped to a specific set of currently-eligible profile ids. False before the first fetch.
 */
export function hasProviderAccountModelLists(providerId: string, profileIds?: ReadonlySet<string>): boolean {
  return matchingAccountLists(providerId, profileIds).length > 0;
}

/**
 * Whether any recorded per-account live model list for `providerId` (optionally scoped to `profileIds`) carries
 * `modelId` (matching `models` or `rawModels`, case-insensitively). Returns undefined when no matching list exists.
 */
export function providerAccountListsModel(
  providerId: string,
  modelId: string | undefined,
  profileIds?: ReadonlySet<string>,
): boolean | undefined {
  const target = modelId?.trim().toLowerCase();
  if (!target) {
    return undefined;
  }
  const matched = matchingAccountLists(providerId, profileIds);
  if (matched.length === 0) {
    return undefined;
  }
  return matched.some(
    (list) =>
      list.models.some((model) => model.id.trim().toLowerCase() === target) ||
      (list.rawModels?.some((raw) => raw.id.trim().toLowerCase() === target) ?? false),
  );
}

function bundledDeclaresPerKeyRouterDiscovery(providerId: string): boolean {
  const target = normalizeProviderKey(providerId);
  if (!target) {
    return false;
  }
  for (const entry of BUNDLED_PLUGIN_METADATA) {
    for (const [manifestProvider, caps] of Object.entries(entry.manifest.providerRouter ?? {})) {
      if (
        normalizeProviderKey(manifestProvider) === target &&
        caps?.perKeyModels === true &&
        caps?.enrichDiscoveredModels === true
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Leaf/boot-safe check for whether a bundled per-key router currently has an active live model list replacing its
 * fallback catalogue rows: checks static bundled manifest metadata (no plugin registry or config load) and persisted
 * per-account lists. False before the first fetch.
 */
export function bundledProviderHasActivePerKeyModelList(
  providerId: string,
  profileIds?: ReadonlySet<string>,
): boolean {
  const key = normalizeProviderKey(providerId);
  if (!key) {
    return false;
  }
  return bundledDeclaresPerKeyRouterDiscovery(key) && hasProviderAccountModelLists(key, profileIds);
}

/**
 * The provider's rows as the union of its accounts' last good lists, first listing first (empty when every list is),
 * or undefined when no account has a list yet (the catalogue's rows stand in until then).
 */
export function unionAccountModelLists(
  providerId: string,
): { models: ModelDefinitionConfig[]; rawModels?: DiscoveredRouterModelRaw[]; fetchedAt: number } | undefined {
  ensureLoaded();
  const byAccount = lists.get(normalizeProviderKey(providerId));
  if (!byAccount || byAccount.size === 0) {
    return undefined;
  }
  const models = new Map<string, ModelDefinitionConfig>();
  const rawModels = new Map<string, DiscoveredRouterModelRaw>();
  let anyRaw = false;
  let fetchedAt = 0;
  for (const list of byAccount.values()) {
    fetchedAt = Math.max(fetchedAt, list.fetchedAt);
    for (const model of list.models) {
      const key = model.id.trim().toLowerCase();
      if (!models.has(key)) {
        models.set(key, model);
      }
    }
    for (const raw of list.rawModels ?? []) {
      anyRaw = true;
      const key = raw.id.trim().toLowerCase();
      if (!rawModels.has(key)) {
        rawModels.set(key, raw);
      }
    }
  }
  // Lists that exist but carry nothing are still the router's answer: nothing is offered, not the catalogue's rows.
  return { models: [...models.values()], ...(anyRaw ? { rawModels: [...rawModels.values()] } : {}), fetchedAt };
}

/**
 * Whether an account's own list carries `modelId`: true or false when the account has a list, undefined when it has
 * none (never listed, or not a per-key router's account), which lets it through.
 */
export function accountListsModel(profileId: string, modelId: string | undefined): boolean | undefined {
  const target = modelId?.trim().toLowerCase();
  if (!target) {
    return undefined;
  }
  ensureLoaded();
  for (const byAccount of lists.values()) {
    const list = byAccount.get(profileId);
    if (list) {
      return list.models.some((model) => model.id.trim().toLowerCase() === target);
    }
  }
  return undefined;
}

/** Tests: start from an empty, unloaded state, optionally reading and writing `file`. */
export function resetAccountModelListsForTests(file?: string): void {
  lists.clear();
  loaded = false;
  filePathOverride = file;
  writeChain = Promise.resolve();
}
