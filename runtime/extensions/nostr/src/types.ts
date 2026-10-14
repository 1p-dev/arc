import { DEFAULT_ACCOUNT_ID, normalizeAccountId, normalizeOptionalAccountId } from "player-one/plugin-sdk/account-id";
import { listCombinedAccountIds, resolveListedDefaultAccountId } from "player-one/plugin-sdk/account-resolution";
import type { PlayerOneConfig } from "../api.js";
import type { NostrProfile } from "./config-schema.js";
import { DEFAULT_RELAYS } from "./default-relays.js";
import { getPublicKeyFromPrivate } from "./nostr-bus.js";

export interface NostrAccountConfig {
  enabled?: boolean;
  name?: string;
  defaultAccount?: string;
  privateKey?: string;
  relays?: string[];
  dmPolicy?: "pairing" | "allowlist" | "open" | "disabled";
  allowFrom?: Array<string | number>;
  profile?: NostrProfile;
}

/**
 * A config field that is not the type the schema says it is.
 *
 * The config on disk is the operator's, not ours, and a hand-edited or
 * machine-merged one can put a number, a list or an object where a string
 * belongs. On mai (task #91, still live on 2026-09-12) one such field reached a
 * `.trim()` and threw `TypeError: a.trim is not a function` -- which took the
 * nostr channel's startup down, skipped its health monitor, and, because
 * `channels.status` walks every channel's resolver, took the whole Channels
 * page with it for every other channel too.
 *
 * So a wrong-typed field is REFUSED BY NAME rather than thrown over: the field
 * is dropped, the account reads as not configured, and the reason says which
 * key to fix. The runtime has to cope with whatever is on disk; it does not get
 * to edit it.
 */
export type NostrConfigRefusal = {
  /** The config path, e.g. `channels.nostr.privateKey`. */
  field: string;
  /** One sentence an operator can act on. */
  message: string;
};

export interface ResolvedNostrAccount {
  accountId: string;
  name?: string;
  enabled: boolean;
  configured: boolean;
  privateKey: string;
  publicKey: string;
  relays: string[];
  profile?: NostrProfile;
  config: NostrAccountConfig;
  /** Every wrong-typed field in this account's config, in the order they were read. */
  configRefusals: NostrConfigRefusal[];
}

/** `a number`, `a list`, `an object` -- enough to recognise what is in the file. */
function describeValueType(value: unknown): string {
  if (Array.isArray(value)) {
    return "a list";
  }
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "number":
      return "a number";
    case "boolean":
      return "true or false";
    case "object":
      return "an object";
    default:
      return `a ${typeof value}`;
  }
}

function refuse(refusals: NostrConfigRefusal[], key: string, value: unknown, expected: string): undefined {
  refusals.push({
    field: `channels.nostr.${key}`,
    message: `channels.nostr.${key} must be ${expected}, but the config has ${describeValueType(value)}. Fix that key and save the config, and the channel will start.`,
  });
  return undefined;
}

/** A string, or nothing plus a named refusal. Never a value another reader will trip over. */
function readString(raw: Record<string, unknown>, key: string, refusals: NostrConfigRefusal[]): string | undefined {
  const value = raw[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  return typeof value === "string" ? value : refuse(refusals, key, value, "text");
}

/** A list of strings. A single string is NOT silently wrapped: say what is wrong. */
function readStringArray(
  raw: Record<string, unknown>,
  key: string,
  refusals: NostrConfigRefusal[],
): string[] | undefined {
  const value = raw[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    return refuse(refusals, key, value, "a list of text values");
  }
  const bad = value.find((entry) => typeof entry !== "string");
  if (bad !== undefined) {
    return refuse(refusals, key, bad, "a list of text values");
  }
  return value as string[];
}

/**
 * The allow list, which the schema has always let carry numbers.
 *
 * Kept as `Array<string | number>` because that is what callers are typed for,
 * but anything that is neither is refused: an object or a nested list here is
 * what reaches `entry.trim()` in the pairing and DM-policy normalisers.
 */
function readAllowFrom(
  raw: Record<string, unknown>,
  key: string,
  refusals: NostrConfigRefusal[],
): Array<string | number> | undefined {
  const value = raw[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    return refuse(refusals, key, value, "a list of pubkeys");
  }
  const bad = value.find((entry) => typeof entry !== "string" && typeof entry !== "number");
  if (bad !== undefined) {
    return refuse(refusals, key, bad, "a list of pubkeys");
  }
  return value as Array<string | number>;
}

function readDmPolicy(
  raw: Record<string, unknown>,
  refusals: NostrConfigRefusal[],
): NostrAccountConfig["dmPolicy"] | undefined {
  const value = readString(raw, "dmPolicy", refusals);
  if (value === undefined) {
    return undefined;
  }
  if (value === "pairing" || value === "allowlist" || value === "open" || value === "disabled") {
    return value;
  }
  refusals.push({
    field: "channels.nostr.dmPolicy",
    message: `channels.nostr.dmPolicy must be pairing, allowlist, open or disabled, but the config has "${value}". Fix that key and save the config.`,
  });
  return undefined;
}

function readProfile(raw: Record<string, unknown>, refusals: NostrConfigRefusal[]): NostrProfile | undefined {
  const value = raw.profile;
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return refuse(refusals, "profile", value, "an object");
  }
  return value as NostrProfile;
}

function readEnabled(raw: Record<string, unknown>, refusals: NostrConfigRefusal[]): boolean | undefined {
  const value = raw.enabled;
  if (value === undefined || value === null) {
    return undefined;
  }
  return typeof value === "boolean" ? value : refuse(refusals, "enabled", value, "true or false");
}

/** The raw `channels.nostr` object, read as unknown because that is what it is. */
function rawNostrConfig(cfg: PlayerOneConfig): Record<string, unknown> {
  const section = (cfg.channels as Record<string, unknown> | undefined)?.nostr;
  return section && typeof section === "object" && !Array.isArray(section) ? (section as Record<string, unknown>) : {};
}

/**
 * Every field of `channels.nostr`, type-checked once, with the refusals it
 * collected.
 *
 * One reader for the whole section so a field is never validated in one caller
 * and trusted raw in another -- which is exactly how the account id resolvers
 * below came to hand a non-string to `normalizeOptionalAccountId`, whose first
 * act is `(value ?? "").trim()`.
 */
function readNostrConfig(cfg: PlayerOneConfig): { config: NostrAccountConfig; refusals: NostrConfigRefusal[] } {
  const raw = rawNostrConfig(cfg);
  const refusals: NostrConfigRefusal[] = [];
  const config: NostrAccountConfig = {
    enabled: readEnabled(raw, refusals),
    name: readString(raw, "name", refusals),
    defaultAccount: readString(raw, "defaultAccount", refusals),
    privateKey: readString(raw, "privateKey", refusals),
    relays: readStringArray(raw, "relays", refusals),
    dmPolicy: readDmPolicy(raw, refusals),
    allowFrom: readAllowFrom(raw, "allowFrom", refusals),
    profile: readProfile(raw, refusals),
  };
  return { config, refusals };
}

function resolveConfiguredDefaultNostrAccountId(cfg: PlayerOneConfig): string | undefined {
  return normalizeOptionalAccountId(readNostrConfig(cfg).config.defaultAccount);
}

/**
 * List all configured Nostr account IDs
 */
export function listNostrAccountIds(cfg: PlayerOneConfig): string[] {
  const { config } = readNostrConfig(cfg);
  return listCombinedAccountIds({
    configuredAccountIds: [],
    implicitAccountId: config.privateKey
      ? (normalizeOptionalAccountId(config.defaultAccount) ?? DEFAULT_ACCOUNT_ID)
      : undefined,
  });
}

/**
 * Get the default account ID
 */
export function resolveDefaultNostrAccountId(cfg: PlayerOneConfig): string {
  return resolveListedDefaultAccountId({
    accountIds: listNostrAccountIds(cfg),
    configuredDefaultAccountId: resolveConfiguredDefaultNostrAccountId(cfg),
  });
}

/**
 * Resolve a Nostr account from config.
 *
 * Never throws for a badly typed config: a wrong-typed field is dropped and
 * named in `configRefusals`, and the account reads as not configured. Everything
 * downstream of this -- channel startup, the health monitor, `channels.status`,
 * the setup surface -- then sees an ordinary unconfigured account with a reason
 * attached rather than a TypeError from three frames deeper.
 */
export function resolveNostrAccount(opts: { cfg: PlayerOneConfig; accountId?: string | null }): ResolvedNostrAccount {
  const { config, refusals } = readNostrConfig(opts.cfg);
  const accountId = normalizeAccountId(opts.accountId ?? resolveDefaultNostrAccountId(opts.cfg));

  const baseEnabled = config.enabled !== false;
  const privateKey = config.privateKey ?? "";
  // `configured` still means exactly what it meant: there is a private key.
  // A wrong-typed `privateKey` is dropped above, so it lands here as absent --
  // which is the honest reading, and the refusal says why. A wrong-typed field
  // the channel does not need to run (a `name`, a `profile`) does NOT disable a
  // working channel; it is reported and skipped.
  const configured = Boolean(privateKey.trim());

  let publicKey = "";
  if (configured) {
    try {
      publicKey = getPublicKeyFromPrivate(privateKey);
    } catch {
      // Invalid key - leave publicKey empty, configured will indicate issues
    }
  }

  return {
    accountId,
    name: config.name?.trim() || undefined,
    enabled: baseEnabled,
    configured,
    privateKey,
    publicKey,
    relays: config.relays ?? DEFAULT_RELAYS,
    profile: config.profile,
    config,
    configRefusals: refusals,
  };
}

/** The one sentence to show a person, when the config has something wrong in it. */
export function describeNostrConfigRefusals(refusals: readonly NostrConfigRefusal[]): string | undefined {
  if (refusals.length === 0) {
    return undefined;
  }
  return refusals.map((refusal) => refusal.message).join(" ");
}
