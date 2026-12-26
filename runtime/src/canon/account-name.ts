/**
 * Canon fact: the account name (operator ruling 20 — "account name should be
 * a first-class citizen").
 *
 * The DATA stays where it lives (`metadata.displayName` on the credential,
 * non-secret, so it follows the exact credential across every surface); this
 * module owns the RULES:
 *
 * - READ: `authProfileDisplayName` — the one accessor. Surfaces fall back to
 *   their own account labels when it is unset, but nobody re-implements the
 *   metadata read.
 * - WRITE precedence (#445): "a writer that states the key wins; only an
 *   absent one is filled in" — `carryForwardOperatorMetadata`, applied at the
 *   deliberate-upsert seam so every credential replacement (reconnect,
 *   upsert, migration) preserves the operator's own fields in the store.
 *   An intentional CLEAR is never resurrected because the clear path writes
 *   the profile directly rather than through the carry.
 * - RECONNECT intent (#485, ruling 8b): the name follows the operator's SLOT
 *   intent — the row that ends up holding a reconnected credential takes the
 *   origin row's name (the plugin's carry helper stamps it on the outgoing
 *   credential BEFORE the upsert, so this same precedence lands it).
 *
 * Collision note: Anthropic's provider payload also carries a field named
 * `details.displayName` inside the parsed ACCOUNT record — that is provider
 * profile data, a different fact with the same name. The operator-authored
 * name lives only under the credential metadata key owned here.
 */

import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import { ACCOUNT_PLAN_METADATA_KEY } from "./account-plan.js";

export const PROVIDER_ACCOUNT_NAME_MAX_LENGTH = 64;

export type AccountDisplayNameInput = {
  /** The operator's own name for the connection, if it has one. */
  accountName?: string | null;
  /** The account's email, if the sign-in gave one. */
  email?: string | null;
  /** The provider's name, the last resort ("OpenAI", "xAI", "ElevenLabs"). */
  providerName: string;
};

/**
 * What a surface CALLS one account, in the one order (Frank, 2026-11-14): the
 * connection's name, else the account's email, else the provider's name. A key
 * has no email, so a nameless key reads as its provider. The UI's copy is
 * ui/src/lib/accountName.ts, pinned to this by account-name.ui-parity.test.ts.
 * The provider's name is the caller's, since each surface owns its own table of
 * them; `describeProviderAccount` (provider-account-subject.ts) is the notice
 * form, "xAI (FRANK)", and ends at the profile id's tail instead.
 */
export function accountDisplayName(input: AccountDisplayNameInput): string {
  return input.accountName?.trim() || input.email?.trim() || input.providerName;
}
const PROVIDER_ACCOUNT_NAME_METADATA_KEY = "displayName";

/** Operator-defined name for one provider account, stored as non-secret auth
 * profile metadata so it follows the exact credential across every surface. */
export function authProfileDisplayName(
  credential: AuthProfileCredential | undefined, // secret-scan-ok -- typed runtime value, not a literal secret
): string | undefined {
  const value = credential?.metadata?.[PROVIDER_ACCOUNT_NAME_METADATA_KEY];
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** Return a credential copy with its operator-defined display name set or
 * cleared, preserving every provider-specific metadata field. */
export function withAuthProfileDisplayName(
  credential: AuthProfileCredential, // secret-scan-ok -- typed runtime value, not a literal secret
  displayName: string | undefined,
): AuthProfileCredential {
  const metadata = { ...credential.metadata };
  if (displayName) {
    metadata[PROVIDER_ACCOUNT_NAME_METADATA_KEY] = displayName;
  } else {
    delete metadata[PROVIDER_ACCOUNT_NAME_METADATA_KEY];
  }
  if (Object.keys(metadata).length > 0) {
    return { ...credential, metadata };
  }
  const { metadata: _metadata, ...credentialWithoutMetadata } = credential;
  return credentialWithoutMetadata as AuthProfileCredential;
}

/**
 * Metadata the operator authored rather than the credential writer.
 *
 * A provider mints a fresh credential with no knowledge of these, so every
 * credential replacement -- reconnect, upsert, migration -- would otherwise
 * discard the human-authored fields in the store. Reconnecting is also
 * exactly when someone is looking at the provider list, which makes it the
 * most visible moment to lose a name. The account name is one; whether the
 * account is on a plan (canon/account-plan.ts) is the other.
 */
export const OPERATOR_AUTHORED_METADATA_KEYS = ["displayName", ACCOUNT_PLAN_METADATA_KEY] as const;

/** A print of the address a router connection addressed by the config had last (`agents/auth-profiles/router-moved.ts`). */
export const ROUTER_CONFIG_ADDRESS_PRINT_KEY = "routerConfigAddressPrint";

/** What a credential replacement carries over: a new key says nothing of the operator's fields or the noted address. */
const CARRIED_METADATA_KEYS = [...OPERATOR_AUTHORED_METADATA_KEYS, ROUTER_CONFIG_ADDRESS_PRINT_KEY] as const;

export function carryForwardOperatorMetadata(
  previous: AuthProfileCredential | undefined, // secret-scan-ok: credential shape only
  next: AuthProfileCredential, // secret-scan-ok: credential shape only
): AuthProfileCredential {
  if (!previous) {
    return next;
  }
  const carried: Record<string, string> = {};
  for (const key of CARRIED_METADATA_KEYS) {
    const value = previous.metadata?.[key];
    // A writer that states the key wins; only an absent one is filled in.
    if (typeof value === "string" && value.trim() && next.metadata?.[key] === undefined) {
      carried[key] = value;
    }
  }
  if (Object.keys(carried).length === 0) {
    return next;
  }
  return { ...next, metadata: { ...next.metadata, ...carried } };
}
