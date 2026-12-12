/**
 * Canon fact: an account held on a computer (plan A-1126-42, Frank, 26 Nov 2026: "Build it"; generalised in
 * provider-untangle Step 4 so any extension can register a vendor-CLI own-sign-in provider).
 *
 * A harness on the person's own sign-in (`own-sign-in-on-machine`, e.g. Antigravity CLI) keeps that sign-in on one
 * paired computer, where its CLI keeps it. Arc never sees it, so the account Arc stores for it holds no secret: it
 * records which computer holds a sign-in, what the last read there said about it, and what the person told about it.
 * One account per computer, since the CLI keeps one sign-in per OS user and every agent on that computer shares it.
 *
 * - The provider id (e.g. `google-antigravity`) is kept apart from the harness id (`antigravity`) so the harness's own
 *   model names never read as a routable chat endpoint's. Because routed virtual accounts (`<provider>:via:<adapter>:<prefix>`)
 *   may share the same upstream provider id without being machine-held sign-ins, machine-only behaviour gates on
 *   `credential.type === "machine"` (`isMachineSignInCredentialType`), not unconditionally on `provider`.
 * - The Mode 2 account id is `<provider>:<nodeId>`, the Sidekick node that holds the sign-in; `:via:` virtual account
 *   ids are never machine sign-in ids and are rejected by `nodeIdOfMachineSignInProfile`.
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
 * The account id of `provider`'s sign-in on the computer `nodeId` (`<provider>:<nodeId>`). The provider is the
 * harness definition's `login.provider` or the extension's `ProviderPlugin.id`, passed by every caller.
 */
export function machineSignInProfileId(nodeId: string, provider: MachineSignInProvider): string {
  return `${provider}:${nodeId}`;
}

/**
 * The computer an account id of a sign-in held on a computer names, or undefined for any other id.
 * Routed virtual-account ids (`<provider>:via:<adapter>:<prefix>`) are always rejected so they are
 * never mistaken for a Sidekick `nodeId`.
 */
export function nodeIdOfMachineSignInProfile(profileId: string, provider?: MachineSignInProvider): string | undefined {
  if (isVirtualAccountProfileId(profileId)) {
    return undefined;
  }
  if (provider !== undefined) {
    const prefix = `${provider}:`;
    if (!profileId.startsWith(prefix)) {
      return undefined;
    }
    const nodeId = profileId.slice(prefix.length);
    if (!nodeId.trim() || isVirtualAccountTail(nodeId)) {
      return undefined;
    }
    return nodeId;
  }
  const cut = profileId.indexOf(":");
  if (cut <= 0) {
    return undefined;
  }
  const candidateProvider = profileId.slice(0, cut);
  if (!isMachineSignInProvider(candidateProvider)) {
    return undefined;
  }
  const nodeId = profileId.slice(cut + 1);
  if (!nodeId.trim() || isVirtualAccountTail(nodeId)) {
    return undefined;
  }
  return nodeId;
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
