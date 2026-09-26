/**
 * Canon fact: an account the operator marked as on a plan.
 *
 * A provider's catalogue file may declare `account.accountPlan`: the provider
 * sells a plan (a flat fee with a quota) alongside per-token billing, through
 * the same kind of key, so only the operator knows which one an account is.
 * The connect card then asks, and the answer is stored here.
 *
 * The DATA lives where the account name lives: `metadata.accountPlan` on the
 * credential, non-secret and operator-authored, so it follows the exact
 * credential. It is written as "on" or "off": a connect that states it wins,
 * and a reconnect that does not state it keeps the earlier answer
 * (`OPERATOR_AUTHORED_METADATA_KEYS` in account-name.ts carries it). "off" is
 * stored rather than the key deleted, because an absent key is exactly what the
 * carry fills in.
 *
 * Only "on" reads as on. Applying it (zeroing the cost of the turns the account
 * serves) is the runner's job, not this module's.
 */

import type { CredentialFacts } from "./account-kind.js";

export const ACCOUNT_PLAN_METADATA_KEY = "accountPlan";

/** True when the operator marked this account as on a plan. */
export function authProfileOnPlan(
  credential: { metadata?: Readonly<Record<string, unknown>> } | undefined, // secret-scan-ok -- typed runtime value, not a literal secret
): boolean {
  return credential?.metadata?.[ACCOUNT_PLAN_METADATA_KEY] === "on";
}

/**
 * True when the operator unticked "this account is on a plan" for this
 * account (a stored "off"). On a provider whose accounts are on a plan unless
 * declined (`account.planUnlessDeclined`), only this takes an account off it:
 * an account never answered stays on.
 */
export function authProfileDeclinedPlan(
  credential: { metadata?: Readonly<Record<string, unknown>> } | undefined, // secret-scan-ok -- typed runtime value, not a literal secret
): boolean {
  return credential?.metadata?.[ACCOUNT_PLAN_METADATA_KEY] === "off";
}

/**
 * The metadata entry a connect writes for the operator's answer. An answer of
 * no is written as "off", never by deleting the key: under the carry rule an
 * absent key is filled in from the previous credential, so a deleted key would
 * bring an earlier "on" back on the next reconnect.
 */
export function accountPlanMetadata(onPlan: boolean): Record<string, string> {
  return { [ACCOUNT_PLAN_METADATA_KEY]: onPlan ? "on" : "off" };
}

/**
 * The credential types that are a sign-in: an OAuth credential, or a static
 * sign-in token (`type: "token"`, such as a Claude setup token, which draws on
 * the subscription). On a provider whose catalogue says a sign-in is a plan
 * (`account.plan: "oauth"`), an account of one of these types serves on the
 * plan. The UI keeps a copy (ui/src/components/modelProviders.ts), pinned to
 * this list by ui/src/test/sign-in-types-anchor.test.ts.
 */
export const SIGN_IN_CREDENTIAL_TYPES = ["oauth", "token"] as const;

/** True when a credential of this type is a sign-in. */
export function isSignInCredentialType(type: unknown): boolean {
  return typeof type === "string" && (SIGN_IN_CREDENTIAL_TYPES as readonly string[]).includes(type);
}

/** The credential type of an API key, as the auth-profile store and onboard.status rows write it. */
export const API_KEY_CREDENTIAL_TYPE = "api_key";

/**
 * What the account-kind rule (canon/account-kind.ts) reads about one stored
 * credential: whether it is a sign-in or an API key, and the operator's plan
 * answer for it. The type compares trimmed and lower-cased, as the
 * subscription lookups read it. A stored API-key credential always holds a
 * key (or a reference to one).
 */
export function credentialPlanFacts(
  credential: { type?: unknown; metadata?: Readonly<Record<string, unknown>> } | undefined, // secret-scan-ok -- typed runtime value, not a literal secret
): CredentialFacts {
  const type = typeof credential?.type === "string" ? credential.type.trim().toLowerCase() : undefined;
  return {
    signIn: isSignInCredentialType(type),
    onPlan: authProfileOnPlan(credential),
    declinedPlan: authProfileDeclinedPlan(credential),
    apiKey: type === API_KEY_CREDENTIAL_TYPE,
  };
}
