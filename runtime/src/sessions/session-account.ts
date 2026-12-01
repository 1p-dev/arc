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
import type { SessionHarnessAccount } from "../config/sessions/types.js";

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

/** The row's harness pins that are well formed, by lowercased provider. */
export function harnessAccountsOf(row: SessionAccountRow | undefined): Record<string, SessionHarnessAccount> {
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
      out[key] = { profileId, at: value.at, ...(conversation ? { conversation } : {}) };
    }
  }
  return out;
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

function harnessPin(row: SessionAccountRow, provider: string | undefined): string | undefined {
  const pins = harnessAccountsOf(row);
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
function lastRequestAccount(row: SessionAccountRow, provider: string | undefined): string | undefined {
  const turn = row.lastTurn;
  if (!isRecord(turn) || !isRecord(turn.request)) {
    return undefined;
  }
  const sessionId = text(row.sessionId);
  if (sessionId && text(turn.sessionId) !== sessionId) {
    return undefined;
  }
  const requestProvider = text(turn.request.provider);
  if (provider && !(requestProvider && sameAuthProvider(requestProvider, provider))) {
    return undefined;
  }
  return text(turn.request.authProfileId);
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
  options?: { servedFirst?: boolean },
): SessionAccount | undefined {
  if (!row) {
    return undefined;
  }
  const requestedProvider = text(provider);
  const override = text(row.authProfileOverride);
  const overrideSource = row.authProfileOverrideSource === "user" ? "override-user" : "override-auto";
  if (override && (!requestedProvider || options?.servedFirst)) {
    // The session list, and whoami with no live attempt account: the account the last turn was served on, with the
    // override (the next turn's first try) beside it when they differ. With a provider named, only that provider's.
    const served = lastRequestAccount(row, requestedProvider);
    const overrideApplies = !requestedProvider || overrideMatchesProvider(override, requestedProvider);
    if (served && served !== override && overrideApplies) {
      return { profileId: served, source: "last-turn", override: { profileId: override, source: overrideSource } };
    }
  }
  if (override && (!requestedProvider || overrideMatchesProvider(override, requestedProvider))) {
    return { profileId: override, source: overrideSource };
  }
  const pinned = harnessPin(row, requestedProvider);
  if (pinned) {
    return { profileId: pinned, source: "harness-pin" };
  }
  const last = lastRequestAccount(row, requestedProvider);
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
