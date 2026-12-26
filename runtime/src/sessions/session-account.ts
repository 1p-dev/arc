/**
 * The provider account a session is on, from its own row: the one reader of it.
 *
 * Account placement (part 3) puts every session's account on record. In order:
 *   1. the row's override (`authProfileOverride`): the operator's pick (source `user`), or the runtime's (`auto`,
 *      which is also what an override with no source is); with a provider named, only an override for that provider;
 *   2. a harness session's pin for the provider (`harnessAccounts`, written by the harness pool), which outlives a
 *      restart and a key renewal;
 *   3. the account the session's last measured request went out on (`lastTurn.request.authProfileId`), which every
 *      run writes at its end, spawned sessions included; with a provider named, only a request to that provider.
 *
 * With no provider named (the session list), or `servedFirst` (whoami), the record names the account that served: when the current transcript's
 * last request went out on another account than the override (a model fallback to another provider, or a user's pin
 * that yielded at a limit), that account comes first, as `last-turn`, and the override rides beside it (`override`),
 * still the account the next turn tries first. The row itself is not changed: the override stays as it was.
 *
 * whoami, the session list and the separate compactor read it here; the placer writes the override. Pure: it reads
 * the row it is given, and values of the wrong shape (an older build's, a hand edit) count as absent.
 */

import { normalizeProviderIdForAuth } from "../agents/provider-id.js";
import { lookupMigratedProfile } from "../agents/routing/migration-redirects.js";
import { planDeparturesOf } from "../config/sessions/account-move.js";
import type { SessionHarnessAccount } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { trackOffPathEntryWrite } from "./off-path-entry-writes.js";

const log = createSubsystemLogger("sessions/session-account");

let storeRuntimePromise: Promise<typeof import("../config/sessions/store.runtime.js")> | undefined;
function loadStoreRuntime() {
  storeRuntimePromise ??= import("../config/sessions/store.runtime.js");
  return storeRuntimePromise;
}

const redirectInFlight = new Set<string>();

export type ResolveSessionAccountOptions = {
  servedFirst?: boolean;
  /** Optional override for migrated profile lookup (defaults to revision-cached `lookupMigratedProfile`). */
  resolveMigratedProfile?: (profileId: string) => string | undefined;
  /**
   * Single-session store coordinates: when supplied and a migrated profile ID is
   * encountered on `row`, that single session row is lazily rewritten off-path
   * through a compare-and-swap point update (zero full scans).
   */
  storePath?: string;
  sessionKey?: string;
};

export type SessionAccountSource = "override-user" | "override-auto" | "harness-pin" | "last-turn";

/** The row's override, when the account that served the last turn is another one. */
export type SessionAccountOverride = { profileId: string; source: "override-user" | "override-auto" };

export type SessionAccount = { profileId: string; source: SessionAccountSource; override?: SessionAccountOverride };

const SOURCES: ReadonlySet<string> = new Set<SessionAccountSource>([
  "override-user",
  "override-auto",
  "harness-pin",
  "last-turn",
]);

/** The row's fields this reads; typed loosely because a session meta read carries them as `unknown`. */
export type SessionAccountRow = {
  sessionId?: unknown;
  authProfileOverride?: unknown;
  authProfileOverrideSource?: unknown;
  harnessAccounts?: unknown;
  lastTurn?: unknown;
};

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rawHarnessAccountsOf(row: SessionAccountRow | undefined): Record<string, SessionHarnessAccount> {
  const out: Record<string, SessionHarnessAccount> = {};
  if (!isRecord(row?.harnessAccounts)) {
    return out;
  }
  for (const [provider, value] of Object.entries(row.harnessAccounts)) {
    const key = provider.trim().toLowerCase();
    if (!key || !isRecord(value)) {
      continue;
    }
    const profileId = text(value.profileId);
    if (profileId && typeof value.at === "number" && Number.isFinite(value.at)) {
      const conversation = text(value.conversation);
      const left = Array.isArray(value.left) ? value.left.flatMap((id) => text(id) ?? []) : [];
      const plans = planDeparturesOf(value.plans);
      out[key] = {
        profileId,
        at: value.at,
        ...(conversation ? { conversation } : {}),
        ...(left.length > 0 ? { left } : {}),
        ...(plans ? { plans } : {}),
      };
    }
  }
  return out;
}

/** The account a person named for the session with its model, and the provider they named it for. */
export type PickedSessionAccount = { profileId: string; provider: string };

/** The row's pick; undefined when it has none, or when the runtime chose the account (source `auto`). */
export function pickedSessionAccountOf(
  row: (SessionAccountRow & { providerOverride?: unknown }) | undefined,
  resolveMigratedProfile: (profileId: string) => string | undefined = lookupMigratedProfile,
): PickedSessionAccount | undefined {
  const profileId = row?.authProfileOverrideSource === "user" ? text(row.authProfileOverride) : undefined;
  const provider = text(row?.providerOverride);
  return profileId && provider ? { profileId: resolveMigratedProfile(profileId) ?? profileId, provider } : undefined;
}

function providerPrefixOf(profileId: string): string | undefined {
  const colon = profileId.indexOf(":");
  if (colon <= 0) {
    return undefined;
  }
  const raw = profileId.slice(0, colon).trim().toLowerCase();
  return raw || undefined;
}

type HarnessRedirectPlan = {
  accounts: Record<string, SessionHarnessAccount>;
  changed: boolean;
  replacements: Array<{ oldKey: string; oldProfileId: string; newKey: string; newProfileId: string }>;
};

function computeHarnessAccountRedirects(
  row: SessionAccountRow | undefined,
  resolveMigrated: (profileId: string) => string | undefined,
): HarnessRedirectPlan {
  const raw = rawHarnessAccountsOf(row);
  const out: Record<string, SessionHarnessAccount> = {};
  const replacements: HarnessRedirectPlan["replacements"] = [];
  let changed = false;

  for (const [key, entry] of Object.entries(raw)) {
    const migrated = resolveMigrated(entry.profileId);
    if (!migrated || migrated === entry.profileId) {
      const existing = out[key];
      if (!existing || entry.at >= existing.at) {
        out[key] = entry;
      }
      continue;
    }
    changed = true;
    const upstream = providerPrefixOf(migrated);
    const targetKey = upstream && key !== upstream && key === "cliproxy" ? upstream : key;
    replacements.push({ oldKey: key, oldProfileId: entry.profileId, newKey: targetKey, newProfileId: migrated });
    const existing = out[targetKey];
    if (!existing || entry.at >= existing.at) {
      out[targetKey] = { ...entry, profileId: migrated };
    }
  }
  return { accounts: out, changed, replacements };
}

/** The row's harness pins that are well formed, by lowercased provider (lazily resolving migrated profile IDs). */
export function harnessAccountsOf(
  row: SessionAccountRow | undefined,
  resolveMigratedProfile: (profileId: string) => string | undefined = lookupMigratedProfile,
): Record<string, SessionHarnessAccount> {
  return computeHarnessAccountRedirects(row, resolveMigratedProfile).accounts;
}

/**
 * The row's pins with one provider's set to `account`, or removed when it is undefined. Undefined when none is left,
 * so the field goes from the row rather than staying as an empty object.
 */
export function withHarnessAccount(
  row: SessionAccountRow | undefined,
  provider: string,
  account: SessionHarnessAccount | undefined,
): Record<string, SessionHarnessAccount> | undefined {
  const next = harnessAccountsOf(row);
  const key = provider.trim().toLowerCase();
  if (account) {
    next[key] = account;
  } else {
    delete next[key];
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function harnessPinFromAccounts(
  pins: Record<string, SessionHarnessAccount>,
  provider: string | undefined,
): string | undefined {
  if (provider) {
    return pins[provider.trim().toLowerCase()]?.profileId;
  }
  // No provider named: the pin written last is the one the session's key was most recently served on.
  let latest: SessionHarnessAccount | undefined;
  for (const pin of Object.values(pins)) {
    if (!latest || pin.at > latest.at) {
      latest = pin;
    }
  }
  return latest?.profileId;
}

/**
 * The last request's account: only for the row's current transcript (a reset can keep the old `lastTurn`), and with
 * a provider named, only when the request went to that provider.
 */
function lastRequestAccount(
  row: SessionAccountRow,
  provider: string | undefined,
  resolveMigrated: (profileId: string) => string | undefined,
): string | undefined {
  const turn = row.lastTurn;
  if (!isRecord(turn) || !isRecord(turn.request)) {
    return undefined;
  }
  const sessionId = text(row.sessionId);
  if (sessionId && text(turn.sessionId) !== sessionId) {
    return undefined;
  }
  const rawProfileId = text(turn.request.authProfileId);
  const resolvedProfileId = rawProfileId ? (resolveMigrated(rawProfileId) ?? rawProfileId) : undefined;
  const requestProvider = text(turn.request.provider);
  const effectiveProvider =
    resolvedProfileId && rawProfileId !== resolvedProfileId
      ? (providerPrefixOf(resolvedProfileId) ?? requestProvider)
      : requestProvider;
  if (provider && !(effectiveProvider && sameAuthProvider(effectiveProvider, provider))) {
    return undefined;
  }
  return resolvedProfileId;
}

function tryAssignField<K extends keyof SessionAccountRow>(
  row: SessionAccountRow,
  key: K,
  value: SessionAccountRow[K],
): void {
  try {
    const desc = Object.getOwnPropertyDescriptor(row, key);
    if (desc && desc.writable === false) {
      return;
    }
    if (!desc && !Object.isExtensible(row)) {
      return;
    }
    row[key] = value;
  } catch {
    // Frozen or proxy row: return the redirected value without failing the read.
  }
}

function scheduleSingleSessionAccountRedirect(params: {
  storePath: string;
  sessionKey: string;
  overrideRedirect?: { from: string; to: string };
  harnessReplacements: HarnessRedirectPlan["replacements"];
}): void {
  const flightKey = `${params.storePath}\u0000${params.sessionKey}`;
  if (redirectInFlight.has(flightKey)) {
    return;
  }
  redirectInFlight.add(flightKey);
  const write = loadStoreRuntime()
    .then(({ updateSessionStoreEntry }) =>
      updateSessionStoreEntry({
        storePath: params.storePath,
        sessionKey: params.sessionKey,
        // Compare-and-swap: only rewrite fields that still hold the migrated legacy IDs.
        update: async (current) => {
          const patch: { authProfileOverride?: string; harnessAccounts?: Record<string, SessionHarnessAccount> } = {};
          let changed = false;
          if (params.overrideRedirect && current.authProfileOverride === params.overrideRedirect.from) {
            patch.authProfileOverride = params.overrideRedirect.to;
            changed = true;
          }
          if (params.harnessReplacements.length > 0) {
            const currentPins = rawHarnessAccountsOf(current);
            let pinsChanged = false;
            for (const rep of params.harnessReplacements) {
              const live = currentPins[rep.oldKey];
              if (!live || live.profileId !== rep.oldProfileId) {
                continue;
              }
              pinsChanged = true;
              if (rep.newKey !== rep.oldKey) {
                delete currentPins[rep.oldKey];
              }
              const existingTarget = currentPins[rep.newKey];
              if (!existingTarget || live.at >= existingTarget.at) {
                currentPins[rep.newKey] = { ...live, profileId: rep.newProfileId };
              }
            }
            if (pinsChanged) {
              patch.harnessAccounts = currentPins;
              changed = true;
            }
          }
          return changed ? patch : null;
        },
      }),
    )
    .then((updated) => {
      if (updated) {
        log.info(`evt=session-account-lazy-redirected session=${params.sessionKey}`);
      }
    })
    .catch((err) => {
      log.warn(
        `evt=session-account-lazy-redirect-failed session=${params.sessionKey} error=${err instanceof Error ? err.message : String(err)}`,
      );
    })
    .finally(() => {
      redirectInFlight.delete(flightKey);
    });
  trackOffPathEntryWrite(write);
}

/**
 * Lazily rewrite a single session entry's migrated `authProfileOverride` and/or
 * `harnessAccounts` in memory and (when `storePath` + `sessionKey` are provided)
 * in `sessions.db` via a single-session compare-and-swap point update.
 */
export function redirectMigratedSessionAccount(params: {
  entry: SessionAccountRow | undefined;
  storePath?: string;
  sessionKey?: string;
  resolveMigratedProfile?: (profileId: string) => string | undefined;
}): boolean {
  const { entry } = params;
  if (!entry) {
    return false;
  }
  const resolveMigrated = params.resolveMigratedProfile ?? lookupMigratedProfile;
  const rawOverride = text(entry.authProfileOverride);
  const migratedOverride = rawOverride ? resolveMigrated(rawOverride) : undefined;
  const overrideRedirect =
    rawOverride && migratedOverride && migratedOverride !== rawOverride
      ? { from: rawOverride, to: migratedOverride }
      : undefined;
  const harnessPlan = computeHarnessAccountRedirects(entry, resolveMigrated);
  if (!overrideRedirect && !harnessPlan.changed) {
    return false;
  }
  if (overrideRedirect) {
    tryAssignField(entry, "authProfileOverride", overrideRedirect.to);
  }
  if (harnessPlan.changed) {
    tryAssignField(entry, "harnessAccounts", harnessPlan.accounts);
  }
  if (params.storePath && params.sessionKey) {
    scheduleSingleSessionAccountRedirect({
      storePath: params.storePath,
      sessionKey: params.sessionKey,
      overrideRedirect,
      harnessReplacements: harnessPlan.replacements,
    });
  }
  return true;
}

/** Whether two provider ids name the same provider for accounts (aliases such as `z-ai`/`zai` match). */
function sameAuthProvider(a: string, b: string): boolean {
  return normalizeProviderIdForAuth(a) === normalizeProviderIdForAuth(b);
}

/**
 * Whether an `authProfileOverride` id belongs to `provider`. Profile ids written
 * by the runtime carry a `<provider>:<slug>` prefix; compare the prefix with
 * `normalizeProviderIdForAuth` so aliases (`z-ai`/`zai`, `kimi-coding`/`kimi`)
 * match. A legacy id with no colon names no provider in the row alone, so keep
 * it rather than dropping a custom profile name.
 */
function overrideMatchesProvider(profileId: string, provider: string): boolean {
  const colon = profileId.indexOf(":");
  if (colon <= 0) {
    return true;
  }
  return sameAuthProvider(profileId.slice(0, colon), provider);
}

/** The account the session is on, and where the row says so; undefined when the row records none. */
export function resolveSessionAccount(
  row: SessionAccountRow | undefined,
  provider?: string | null,
  options?: ResolveSessionAccountOptions,
): SessionAccount | undefined {
  if (!row) {
    return undefined;
  }
  const resolveMigrated = options?.resolveMigratedProfile ?? lookupMigratedProfile;
  const rawOverride = text(row.authProfileOverride);
  const migratedOverride = rawOverride ? resolveMigrated(rawOverride) : undefined;
  const overrideRedirect =
    rawOverride && migratedOverride && migratedOverride !== rawOverride
      ? { from: rawOverride, to: migratedOverride }
      : undefined;
  const override = overrideRedirect ? overrideRedirect.to : rawOverride;

  const harnessPlan = computeHarnessAccountRedirects(row, resolveMigrated);
  if (overrideRedirect) {
    tryAssignField(row, "authProfileOverride", overrideRedirect.to);
  }
  if (harnessPlan.changed) {
    tryAssignField(row, "harnessAccounts", harnessPlan.accounts);
  }
  if ((overrideRedirect || harnessPlan.changed) && options?.storePath && options?.sessionKey) {
    scheduleSingleSessionAccountRedirect({
      storePath: options.storePath,
      sessionKey: options.sessionKey,
      overrideRedirect,
      harnessReplacements: harnessPlan.replacements,
    });
  }

  const requestedProvider = text(provider);
  const overrideSource = row.authProfileOverrideSource === "user" ? "override-user" : "override-auto";
  if (override && (!requestedProvider || options?.servedFirst)) {
    // The session list, and whoami with no live attempt account: the account the last turn was served on, with the
    // override (the next turn's first try) beside it when they differ. With a provider named, only that provider's.
    const served = lastRequestAccount(row, requestedProvider, resolveMigrated);
    const overrideApplies = !requestedProvider || overrideMatchesProvider(override, requestedProvider);
    if (served && served !== override && overrideApplies) {
      return { profileId: served, source: "last-turn", override: { profileId: override, source: overrideSource } };
    }
  }
  if (override && (!requestedProvider || overrideMatchesProvider(override, requestedProvider))) {
    return { profileId: override, source: overrideSource };
  }
  const pinned = harnessPinFromAccounts(harnessPlan.accounts, requestedProvider);
  if (pinned) {
    return { profileId: pinned, source: "harness-pin" };
  }
  const last = lastRequestAccount(row, requestedProvider, resolveMigrated);
  return last ? { profileId: last, source: "last-turn" } : undefined;
}

/** A `SessionAccount` read back from a wire row (the gateway's session list); undefined for any other shape. */
export function readSessionAccount(value: unknown): SessionAccount | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const profileId = text(value.profileId);
  const source = value.source;
  if (!profileId || typeof source !== "string" || !SOURCES.has(source)) {
    return undefined;
  }
  const override = readOverride(value.override);
  return { profileId, source: source as SessionAccountSource, ...(override ? { override } : {}) };
}

function readOverride(value: unknown): SessionAccountOverride | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const profileId = text(value.profileId);
  const source = value.source;
  return profileId && (source === "override-user" || source === "override-auto") ? { profileId, source } : undefined;
}
