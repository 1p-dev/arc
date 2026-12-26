import { authProfileDisplayName } from "../../canon/account-name.js";
import {
  MACHINE_SIGN_IN_METADATA,
  isMachineSignInHome,
  isMachineSignInProvider,
  isMachineSignInStatus,
  machineSignInProfileId,
  parseMachineSignInRef,
} from "../../canon/machine-sign-in.js";
import type { SecretRef } from "../../config/types.secrets.js";
import type { AuthProfileCredential, AuthProfileStore, MachineSignInCredential } from "./types.js";

/** True for a sign-in held on a computer (canon `machine-sign-in.ts`): an account that holds no secret. */
export function isMachineSignInCredential(entry: AuthProfileCredential | undefined): entry is MachineSignInCredential {
  return entry?.type === "machine";
}

/**
 * A stored `machine` entry as the account it records, or undefined when it is not one. Only the record's own fields
 * are kept, so nothing else written beside them (a stray secret included) is carried into the store or saved again.
 * The provider must be a provider of sign-ins held on a computer, so a `machine` entry can never name a provider that
 * routes.
 */
export function parseMachineSignInCredential(
  raw: Record<string, unknown>,
  fallbackProvider?: string,
): MachineSignInCredential | undefined {
  const rawProvider = raw.provider ?? fallbackProvider;
  const provider = typeof rawProvider === "string" ? rawProvider.trim().toLowerCase() : "";
  const { nodeId, home, status, statusAt, email, metadata } = raw;
  if (
    !provider ||
    !isMachineSignInProvider(provider) ||
    typeof nodeId !== "string" ||
    !nodeId.trim() ||
    !isMachineSignInStatus(status) ||
    typeof statusAt !== "number" ||
    !Number.isFinite(statusAt) ||
    (home !== undefined && !isMachineSignInHome(home))
  ) {
    return undefined;
  }
  const facts =
    metadata && typeof metadata === "object"
      ? Object.fromEntries(
          Object.entries(metadata).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
        )
      : {};
  return {
    type: "machine",
    provider,
    nodeId,
    ...(home !== undefined ? { home } : {}),
    status,
    statusAt,
    ...(typeof email === "string" && email.trim() ? { email: email.trim() } : {}),
    ...(Object.keys(facts).length > 0 ? { metadata: facts } : {}),
  };
}

/** True when `profileId` is the id a sign-in held on a computer must have: `<provider>:<nodeId>`, `~<home>` after it. */
export function machineSignInIdMatches(profileId: string, account: MachineSignInCredential): boolean {
  return profileId === machineSignInProfileId(account.nodeId, account.provider, account.home);
}

/**
 * Resolve a machine sign-in reference (`<provider>:<nodeId>[~<home>]`) against the auth profile store.
 * Returns the stored `MachineSignInCredential` only when:
 * - `ref` parses as a canonical machine sign-in reference whose provider is a machine sign-in provider now,
 * - the stored entry exists with `type === "machine"` whose provider is a machine sign-in provider now, and
 * - the reference matches the credential's canonical id.
 * Routed account ids (including `:via:` virtual accounts and non-machine credentials), missing entries, and
 * unloaded providers return `undefined` (unavailable).
 */
export function resolveMachineSignInRef(
  ref: string,
  store: Pick<AuthProfileStore, "profiles"> | null | undefined,
): MachineSignInCredential | undefined {
  const parsed = parseMachineSignInRef(ref, { requireRegisteredProvider: true });
  if (!parsed) {
    return undefined;
  }
  const cred = store?.profiles?.[parsed.profileId];
  if (!isMachineSignInCredential(cred)) {
    return undefined;
  }
  if (!isMachineSignInProvider(cred.provider)) {
    return undefined;
  }
  if (!machineSignInIdMatches(parsed.profileId, cred)) {
    return undefined;
  }
  return cred;
}

/**
 * The sign-in homes the store keeps an account for, of `provider`: each `<provider>:<nodeId>~<home>` entry. A home's
 * account is its record, so a home stays known, read and maintained after the last agent that used it goes.
 */
export function storedSignInHomes(
  store: Pick<AuthProfileStore, "profiles"> | null | undefined,
  provider: string,
): Array<{ nodeId: string; home: string }> {
  const wanted = provider.trim().toLowerCase();
  const homes: Array<{ nodeId: string; home: string }> = [];
  for (const [profileId, entry] of Object.entries(store?.profiles ?? {})) {
    if (
      isMachineSignInCredential(entry) &&
      entry.provider === wanted &&
      entry.home !== undefined &&
      isMachineSignInHome(entry.home) &&
      machineSignInIdMatches(profileId, entry)
    ) {
      homes.push({ nodeId: entry.nodeId, home: entry.home });
    }
  }
  return homes;
}

/** The email a status probe last saw for this sign-in (`metadata.seenEmail`), lower case; none when never seen. */
export function seenEmailOf(account: MachineSignInCredential | undefined): string | undefined {
  const seen = account?.metadata?.[MACHINE_SIGN_IN_METADATA.seenEmail]?.trim().toLowerCase();
  return seen || undefined;
}

/**
 * The other sign-ins of the same account as `profileId`: same provider and the same email a probe saw, on any computer
 * or home. Two homes signed into one account do not make more quota, so they share its rest and its quota hold. A told
 * email is never matched: only one the computer showed.
 */
export function sameAccountSignIns(
  store: Pick<AuthProfileStore, "profiles"> | null | undefined,
  profileId: string,
): Array<{ profileId: string; account: MachineSignInCredential }> {
  const self = store?.profiles?.[profileId];
  if (!isMachineSignInCredential(self)) {
    return [];
  }
  const seen = seenEmailOf(self);
  if (!seen) {
    return [];
  }
  const siblings: Array<{ profileId: string; account: MachineSignInCredential }> = [];
  for (const [id, entry] of Object.entries(store?.profiles ?? {})) {
    if (
      id !== profileId &&
      isMachineSignInCredential(entry) &&
      entry.provider === self.provider &&
      machineSignInIdMatches(id, entry) &&
      seenEmailOf(entry) === seen
    ) {
      siblings.push({ profileId: id, account: entry });
    }
  }
  return siblings;
}

/**
 * What tells a sign-in from the others of its provider on the same computer: the operator's name for it, else its
 * email. None when it is the only one there, or has neither. For the operator's own eyes, since it can be an email.
 */
export function signInNameAmongSeveral(
  store: Pick<AuthProfileStore, "profiles"> | null | undefined,
  profileId: string,
): string | undefined {
  const self = store?.profiles?.[profileId];
  if (!isMachineSignInCredential(self)) {
    return undefined;
  }
  const others = Object.entries(store?.profiles ?? {}).some(
    ([id, entry]) =>
      id !== profileId &&
      isMachineSignInCredential(entry) &&
      entry.provider === self.provider &&
      entry.nodeId === self.nodeId &&
      machineSignInIdMatches(id, entry),
  );
  return others ? (authProfileDisplayName(self) ?? (self.email?.trim() || undefined)) : undefined;
}

/**
 * The reference a stored entry's secret is held by, if any: the key's, the token's or the sign-in's. A sign-in held on
 * a computer holds none, so it has none, and nothing that reads this can take it for one of the others.
 */
export function storedSecretRefOf(entry: AuthProfileCredential): SecretRef | undefined {
  switch (entry.type) {
    case "api_key":
      return entry.keyRef;
    case "token":
      return entry.tokenRef;
    case "oauth":
      return entry.oauthRef;
    case "machine":
      return undefined;
  }
}
