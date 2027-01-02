/**
 * Canon fact: an account held on a computer (plan A-1126-42, Frank, 26 Nov 2026: "Build it"; generalised in
 * provider-untangle Step 4 so any extension can register a vendor-CLI own-sign-in provider).
 *
 * A harness on the person's own sign-in (`own-sign-in-on-machine`, e.g. Antigravity CLI) keeps that sign-in on one
 * paired computer, where its CLI keeps it. Arc never sees it, so the account Arc stores for it holds no secret: it
 * records which computer holds a sign-in, what the last read there said about it, and what the person told about it.
 * One account per sign-in: the CLI keeps one sign-in per home, so every agent in the account's own home on a computer
 * shares one, and an agent with a sign-in home of its own there (`agent_harness.sign_in_home`) has that home's.
 *
 * - The provider id (e.g. `google-antigravity`) is kept apart from the harness id (`antigravity`) so the harness's own
 *   model names never read as a routable chat endpoint's. Because routed virtual accounts (`<provider>:via:<adapter>:<prefix>`)
 *   may share the same upstream provider id without being machine-held sign-ins, machine-only behaviour gates on
 *   `credential.type === "machine"` (`isMachineSignInCredentialType`), not unconditionally on `provider`.
 * - The Mode 2 account id is `<provider>:<nodeId>`, the Sidekick node that holds the sign-in, with `~<home>` after it for
 *   a sign-in home of its own (`machineSignInProfileId`); `:via:` virtual account ids are never machine sign-in ids and
 *   are rejected by `nodeIdOfMachineSignInProfile`.
 * - Its status is what the last read on that computer said: `signed-in`, `needs-verifying` (the maker refused the
 *   account as not eligible until it is verified) or `expired` (the read failed on the sign-in).
 *
 * The stored record is `MachineSignInCredential` (`agents/auth-profiles/types.ts`, credential type `machine`). It never
 * routes, never bills and is never resolved to a credential. This module imports nothing.
 */

/** The provider of Google Antigravity (shared by Mode 2 machine-held sign-ins and routed `:via:` accounts). */
export const GOOGLE_ANTIGRAVITY_PROVIDER = "google-antigravity";

/** Built-in seed list of providers that support Mode 2 sign-ins held on a computer (`credential.type === "machine"`). */
export const MACHINE_SIGN_IN_PROVIDERS = [GOOGLE_ANTIGRAVITY_PROVIDER] as const;

/** A provider id whose accounts are sign-ins held on a computer (open to extension-registered providers). */
export type MachineSignInProvider = string;

/** A machine sign-in registration entry (provider id, plus optional harness routing id). */
export type MachineSignInRegistration = string | { provider: string; harness?: string };

const extraMachineSignInProviders = new Map<string, string | undefined>();
let machineSignInProviderResolver: (() => Iterable<MachineSignInRegistration>) | undefined;
let routableProviderGuard: ((provider: string) => boolean) | undefined;

function normalizeMachineSignInProvider(value: string | undefined): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function normalizeMachineSignInHarness(value: string | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  return normalized || undefined;
}

/** True when `value` is in the built-in seed list of providers that support Mode 2 machine-held sign-ins. */
export function isBuiltInMachineSignInProvider(value: string | undefined): boolean {
  const normalized = normalizeMachineSignInProvider(value);
  return Boolean(normalized) && (MACHINE_SIGN_IN_PROVIDERS as readonly string[]).includes(normalized);
}

/**
 * True only when a stored credential is a Mode 2 machine-held sign-in (`type === "machine"`).
 * Gate machine-only behaviour on this predicate rather than unconditionally on a provider id,
 * since routed `:via:` accounts can share the same upstream provider id.
 */
export function isMachineSignInCredentialType(
  credential: { readonly type?: unknown; readonly provider?: unknown } | null | undefined,
): boolean {
  return credential?.type === "machine";
}

function isVirtualAccountTail(tail: string): boolean {
  const normalized = tail.trim().toLowerCase();
  return normalized === "via" || normalized.startsWith("via:") || normalized.includes(":via:");
}

/**
 * True when `profileId` carries the virtual-account `:via:` transport marker
 * (`<upstreamProvider>:via:<adapter>:<prefix>`).
 */
export function isVirtualAccountProfileId(profileId: string | undefined): boolean {
  if (typeof profileId !== "string") {
    return false;
  }
  const trimmed = profileId.trim();
  const cut = trimmed.indexOf(":");
  if (cut <= 0) {
    return false;
  }
  return isVirtualAccountTail(trimmed.slice(cut + 1));
}

function isBlockedRoutableProvider(normalized: string): boolean {
  if (!normalized || isBuiltInMachineSignInProvider(normalized)) {
    return false;
  }
  return Boolean(routableProviderGuard?.(normalized));
}

/**
 * Wire a guard that identifies providers routable by the catalogue or a plugin without canon importing either.
 * Any routable provider is refused by `registerMachineSignInProvider` and ignored from dynamic/manifest resolvers.
 */
export function setRoutableProviderGuard(guard: ((provider: string) => boolean) | undefined): void {
  routableProviderGuard = guard;
}

/**
 * Register an additional machine sign-in provider id and optional harness id (used by extensions and tests).
 * Refuses empty ids and any provider routable by the catalogue or a plugin.
 */
export function registerMachineSignInProvider(provider: string, harness?: string): boolean {
  const normalized = normalizeMachineSignInProvider(provider);
  if (!normalized || isBlockedRoutableProvider(normalized)) {
    return false;
  }
  extraMachineSignInProviders.set(normalized, normalizeMachineSignInHarness(harness));
  return true;
}

/** Remove a dynamically registered machine sign-in provider id (primarily for test isolation). */
export function unregisterMachineSignInProvider(provider: string): void {
  const normalized = normalizeMachineSignInProvider(provider);
  if (normalized) {
    extraMachineSignInProviders.delete(normalized);
  }
}

/** Wire a resolver that supplies manifest- or plugin-declared machine sign-in entries without canon importing plugins. */
export function setMachineSignInProviderResolver(
  resolver: (() => Iterable<MachineSignInRegistration>) | undefined,
): void {
  machineSignInProviderResolver = resolver;
}

function readResolvedEntries(): Array<{ provider: string; harness?: string }> {
  if (!machineSignInProviderResolver) {
    return [];
  }
  const entries: Array<{ provider: string; harness?: string }> = [];
  for (const raw of machineSignInProviderResolver()) {
    const provider = normalizeMachineSignInProvider(typeof raw === "string" ? raw : raw?.provider);
    if (!provider || isBlockedRoutableProvider(provider)) {
      continue;
    }
    const harness = typeof raw === "string" ? undefined : normalizeMachineSignInHarness(raw?.harness);
    entries.push({ provider, ...(harness ? { harness } : {}) });
  }
  return entries;
}

/** Every currently known machine sign-in provider id (built-in seed + registered + manifest/plugin resolver). */
export function listMachineSignInProviders(): string[] {
  const providers = new Set<string>(MACHINE_SIGN_IN_PROVIDERS);
  for (const id of extraMachineSignInProviders.keys()) {
    if (!isBlockedRoutableProvider(id)) {
      providers.add(id);
    }
  }
  for (const entry of readResolvedEntries()) {
    providers.add(entry.provider);
  }
  return [...providers].toSorted((left, right) => left.localeCompare(right));
}

export function isMachineSignInProvider(value: string | undefined): value is MachineSignInProvider {
  const normalized = normalizeMachineSignInProvider(value);
  if (!normalized) {
    return false;
  }
  if (isBuiltInMachineSignInProvider(normalized)) {
    return true;
  }
  if (isBlockedRoutableProvider(normalized)) {
    return false;
  }
  if (extraMachineSignInProviders.has(normalized)) {
    return true;
  }
  return readResolvedEntries().some((entry) => entry.provider === normalized);
}

/** Harness id registered for a machine sign-in provider (from dynamic registration or manifest resolver). */
export function machineSignInHarnessOfProvider(provider: string | undefined): string | undefined {
  const normalized = normalizeMachineSignInProvider(provider);
  if (!normalized || isBlockedRoutableProvider(normalized)) {
    return undefined;
  }
  const direct = extraMachineSignInProviders.get(normalized);
  if (direct) {
    return direct;
  }
  return readResolvedEntries().find((entry) => entry.provider === normalized && entry.harness)?.harness;
}

/** Machine sign-in provider id registered for `harness` (from dynamic registration or manifest resolver). */
export function machineSignInProviderOfHarness(harness: string | undefined): string | undefined {
  const normalized = normalizeMachineSignInHarness(harness);
  if (!normalized) {
    return undefined;
  }
  for (const [provider, mappedHarness] of extraMachineSignInProviders.entries()) {
    if (mappedHarness === normalized && !isBlockedRoutableProvider(provider)) {
      return provider;
    }
  }
  return readResolvedEntries().find((entry) => entry.harness === normalized)?.provider;
}

/** What the last read on the computer said about its sign-in. */
export const MACHINE_SIGN_IN_STATUSES = ["signed-in", "needs-verifying", "expired"] as const;
export type MachineSignInStatus = (typeof MACHINE_SIGN_IN_STATUSES)[number];

export function isMachineSignInStatus(value: unknown): value is MachineSignInStatus {
  return typeof value === "string" && (MACHINE_SIGN_IN_STATUSES as readonly string[]).includes(value);
}

/**
 * Where a sign-in held on a computer lives: the Sidekick node, and the CLI's home there when it is not the account's own
 * (`agent_harness.sign_in_home`). No `home` is the account's own home, the one every agent on the computer
 * shared before homes existed.
 */
export type MachineSignInTarget = { nodeId: string; home?: string };

/**
 * A sign-in home is one folder name under the home of the account Sidekick runs as (`agy2-home` is `~/agy2-home`):
 * lower-case letters, digits, dot, underscore and hyphen, starting with a letter or digit (so never `.gemini` or `..`),
 * at most 64. One name keeps the path on the computer's side, keeps the account id readable, and stops two spellings of
 * one folder: lower case only, since a macOS folder answers to any case and every store id is compared lower-cased.
 */
const SIGN_IN_HOME = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

/**
 * Separates the node id from the home in an account id. Node ids may hold `:` (`machines/validate.ts`), and neither a
 * node id nor a home name may hold `~`, so the split is never ambiguous.
 */
const HOME_SEPARATOR = "~";

/** True for a name a sign-in home may have (`SIGN_IN_HOME`). */
export function isMachineSignInHome(value: unknown): value is string {
  return typeof value === "string" && SIGN_IN_HOME.test(value) && !value.includes("..");
}

/** The home of a target as its key part: none for the account's own home. */
function homeOf(home: string | null | undefined): string | undefined {
  return typeof home === "string" && home ? home : undefined;
}

/**
 * The account id of `provider`'s sign-in on the computer `nodeId`: `<provider>:<nodeId>` in the account's own home (the
 * id every sign-in had before homes, kept so nothing moves), `<provider>:<nodeId>~<home>` in a home of its own. The
 * provider is the harness definition's `login.provider` or the extension's `ProviderPlugin.id`, passed by every caller.
 */
export function machineSignInProfileId(nodeId: string, provider: MachineSignInProvider, home?: string | null): string {
  const own = homeOf(home);
  return own ? `${provider}:${nodeId}${HOME_SEPARATOR}${own}` : `${provider}:${nodeId}`;
}

/** The key of a target inside one harness's caches: the node id, with `~<home>` for a home of its own. */
export function machineSignInTargetKey(target: MachineSignInTarget): string {
  const own = homeOf(target.home);
  return own ? `${target.nodeId.trim()}${HOME_SEPARATOR}${own}` : target.nodeId.trim();
}

/** The target a sign-in id's tail (after `<provider>:`) names, or undefined when it names none. */
function targetOfTail(tail: string): MachineSignInTarget | undefined {
  if (!tail.trim() || isVirtualAccountTail(tail)) {
    return undefined;
  }
  const cut = tail.indexOf(HOME_SEPARATOR);
  if (cut < 0) {
    return { nodeId: tail };
  }
  const nodeId = tail.slice(0, cut);
  const home = tail.slice(cut + HOME_SEPARATOR.length);
  if (!nodeId.trim() || !isMachineSignInHome(home)) {
    return undefined;
  }
  return { nodeId, home };
}

/**
 * The computer and home an account id of a sign-in held on a computer names, or undefined for any other id. Routed
 * virtual-account ids (`<provider>:via:<adapter>:<prefix>`) are always rejected so they are never mistaken for a
 * Sidekick `nodeId`.
 */
export function machineSignInTargetOfProfile(
  profileId: string,
  provider?: MachineSignInProvider,
): MachineSignInTarget | undefined {
  if (isVirtualAccountProfileId(profileId)) {
    return undefined;
  }
  if (provider !== undefined) {
    const prefix = `${provider}:`;
    return profileId.startsWith(prefix) ? targetOfTail(profileId.slice(prefix.length)) : undefined;
  }
  const cut = profileId.indexOf(":");
  if (cut <= 0) {
    return undefined;
  }
  const candidateProvider = profileId.slice(0, cut);
  if (!isMachineSignInProvider(candidateProvider)) {
    return undefined;
  }
  return targetOfTail(profileId.slice(cut + 1));
}

/**
 * The computer an account id of a sign-in held on a computer names, or undefined for any other id: the node id alone,
 * whatever home the id names (`machineSignInTargetOfProfile` gives both).
 */
export function nodeIdOfMachineSignInProfile(profileId: string, provider?: MachineSignInProvider): string | undefined {
  return machineSignInTargetOfProfile(profileId, provider)?.nodeId;
}

/**
 * The node id a paired computer's record holds: letters, digits, dot, colon, underscore, and hyphen, beginning with a
 * letter or digit, up to 128 characters. Single owner shared by `machines/validate.ts` (`readNodeId`) and
 * `parseMachineSignInRef`.
 */
export const MACHINE_NODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** True when `value` matches `MACHINE_NODE_ID_PATTERN` exactly (never trimmed or folded). */
export function isValidMachineNodeId(value: unknown): value is string {
  return typeof value === "string" && MACHINE_NODE_ID_PATTERN.test(value);
}

/** Lowercase canonical provider id shape for read-time parsing when a dynamic provider extension is not loaded. */
const MACHINE_SIGN_IN_PROVIDER_SHAPE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Validated parts of a machine sign-in reference (`<provider>:<nodeId>` or `<provider>:<nodeId>~<home>`). */
export type ParsedMachineSignInRef = {
  profileId: string;
  provider: MachineSignInProvider;
  nodeId: string;
  home?: string;
};

/**
 * Parse and validate a machine sign-in account id (`<provider>:<nodeId>` or `<provider>:<nodeId>~<home>`), built on
 * `machineSignInTargetOfProfile` and `machineSignInProfileId`. Accepts a value only when it parses cleanly and
 * re-serializes to exactly itself (canonical form).
 *
 * - Write boundaries (`requireRegisteredProvider: true`, the default): also require `isMachineSignInProvider(provider)`.
 * - Read boundaries (`requireRegisteredProvider: false`): validate shape only, because providers can register at
 *   runtime and a stored ref whose provider is not currently loaded must still read back as unavailable.
 */
export function parseMachineSignInRef(
  value: unknown,
  options?: { requireRegisteredProvider?: boolean },
): ParsedMachineSignInRef | undefined {
  if (typeof value !== "string" || !value || isVirtualAccountProfileId(value)) {
    return undefined;
  }
  const cut = value.indexOf(":");
  if (cut <= 0) {
    return undefined;
  }
  const provider = value.slice(0, cut);
  if (!MACHINE_SIGN_IN_PROVIDER_SHAPE.test(provider)) {
    return undefined;
  }
  if (options?.requireRegisteredProvider !== false && !isMachineSignInProvider(provider)) {
    return undefined;
  }
  const target = machineSignInTargetOfProfile(value, provider);
  if (!target || !isValidMachineNodeId(target.nodeId)) {
    return undefined;
  }
  const canonical = machineSignInProfileId(target.nodeId, provider, target.home);
  if (canonical !== value) {
    return undefined;
  }
  return {
    profileId: canonical,
    provider,
    nodeId: target.nodeId,
    ...(target.home ? { home: target.home } : {}),
  };
}

/** True when `value` is a strictly valid machine sign-in account id (`<provider>:<nodeId>[~<home>]`). */
export function isValidMachineSignInRef(
  value: unknown,
  options?: { requireRegisteredProvider?: boolean },
): value is string {
  return parseMachineSignInRef(value, options) !== undefined;
}

/**
 * Keys of the account's `metadata`: the plan worked out from the limits the last read showed, and the computer's name
 * at that read. The email the person told is the credential's own `email`, marked by `emailTold` as never checked.
 */
export const MACHINE_SIGN_IN_METADATA = {
  plan: "plan",
  /** Epoch ms (as a decimal string) when `plan` was last observed from a session. */
  planAt: "planAt",
  computerName: "computerName",
  /** "1" when `email` is what the person told, which nothing checked. */
  emailTold: "emailTold",
  /** "1" when the last status probe that answered showed no sign-in there; `seenEmail` keeps the one seen before. */
  signInGone: "signInGone",
  /**
   * The email the last status probe on the computer showed for this sign-in, as seen (never told). Two sign-ins whose
   * seen emails match are one account, so they share its quota and its rest.
   */
  seenEmail: "seenEmail",
  /**
   * "1" once `email` is the account's identity anchor (`agents/harnesses/machine-sign-in-identity.ts`): set on every
   * account made since the identity check came, and on an older one at its first probe after the upgrade.
   */
  identityAnchored: "identityAnchored",
  /** Epoch ms (decimal) since a probe saw another email than the anchor: starts and resumes are refused until confirmed. */
  identityDriftAt: "identityDriftAt",
  /** "1" when an older account's first probe found another email than it was told, and took that: check it on Accounts. */
  identityCheck: "identityCheck",
  /** "1" after a restore: nothing has rechecked the identity on this installation yet, so starts wait for a probe. */
  identityRecheckDue: "identityRecheckDue",
  /**
   * Epoch ms (decimal) since the sign-in was made again there and no status read has shown who it is: a chat started
   * before that goes on only once a read has. Gone at the next read that does.
   */
  signInUnreadSince: "signInUnreadSince",
  /**
   * Epoch ms (decimal) when a status read last showed another account than the one before, or the sign-in was made
   * again with none seen before to compare: a chat started before that, with no account recorded, does not go on.
   */
  accountMovedAt: "accountMovedAt",
} as const;

/** Parse `metadata.planAt` as a positive finite epoch-ms timestamp, or undefined when absent/invalid. */
export function parseMachineSignInPlanAt(metadata: Readonly<Record<string, string>> | undefined): number | undefined {
  const raw = metadata?.[MACHINE_SIGN_IN_METADATA.planAt];
  if (typeof raw !== "string" || !raw.trim()) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : undefined;
}
