/**
 * Sanitize provider account rows and identity profiles for sandboxed sessions (`providers` `list` and `whoami`).
 *
 * `onboard.status` rows carry the owner's personal details and provider-side identifiers: an OAuth or virtual
 * account's `email`, `name`, `orgName`, `accountId`, `userId`, `accountUserId`, and identifying keys inside `details`
 * (`displayName`, `organizationUuid`, `accountId`, `userId`, `accountUserId`, `preferredUsername`, `viaRef`, `email`),
 * a derived router account's `routerAccount.label` / `routerAccount.ref` and `via.ref`, a computer sign-in's
 * `machineSignIn.email`, `nodeId`, `computerName` and `customName` (so its `signIn` line says "its computer"), a
 * keyless endpoint's `endpointLocation` (its host name or `"this machine"`), the
 * row's own `customName`, and a health issue's `label` / `accountSubject` (the account's display name). Trusted agents
 * read them as the operator does; sandboxed callers receive none of them.
 *
 * A router account's `prefix` (`routerAccount.prefix`, `via.prefix`) is kept only when it is a name Arc gives itself
 * (`a1`): the owner may have named the account after a person, and its id is then a stand-in too.
 *
 * Note on `details`: `account.details` is a verbatim per-provider escape hatch stripped here via a deny-list covering
 * every current writer (`anthropic-subscription`, `openai-codex`, `xai-subscription`, and `cliproxy` `vendor-usage`).
 * Any new provider that writes personal or identifying keys into `details` must add them to
 * `SANDBOX_STRIPPED_ACCOUNT_DETAIL_FIELDS`.
 *
 * Note on profile ids: a provider's first OAuth account gets `<provider>:default`; a free preferred id that does not
 * name the account is kept as given; any other new OAuth row gets an opaque id (`<provider>:acct-<8 hex>`). A sandboxed
 * `providers` caller sees every id whose tail is not one Arc gives itself, wherever it appears in an answer (`id`, `accountOrder`,
 * notes, a cooldown's `label`, a disconnect's `auth.profiles.<id>` entries), as a stand-in `<provider>:acct-<10 hex>`,
 * and id-taking actions map its stand-ins back (`sandboxed-profile-ids.ts`); `whoami` withholds `accountId` and
 * `accountOverride` when sandboxed.
 */

import { isArcRouterAccountName } from "./sandboxed-profile-ids.js";

const SANDBOX_STRIPPED_ACCOUNT_FIELDS = ["email", "name", "orgName", "accountId", "userId", "accountUserId"] as const;

const SANDBOX_STRIPPED_ACCOUNT_DETAIL_FIELDS = [
  "displayName",
  "organizationUuid",
  "accountId",
  "userId",
  "accountUserId",
  "preferredUsername",
  "viaRef",
  "email",
] as const;

const SANDBOX_STRIPPED_ROUTER_ACCOUNT_FIELDS = ["label", "ref"] as const;
const SANDBOX_STRIPPED_VIA_FIELDS = ["ref"] as const;
const SANDBOX_STRIPPED_MACHINE_SIGN_IN_FIELDS = [
  "email",
  "emailUnchecked",
  "nodeId",
  "computerName",
  "customName",
] as const;
/** A health issue's account words: the operator's display name for the account (`describeStoredProviderAccount`). */
const SANDBOX_STRIPPED_ISSUE_FIELDS = ["label", "accountSubject"] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function omitFields<T extends Record<string, unknown>>(value: T, fields: readonly string[]): T {
  const rest: Record<string, unknown> = { ...value };
  for (const field of fields) {
    delete rest[field];
  }
  return rest as T;
}

/** Strip personal and provider-identifier fields from an account profile for a sandboxed caller. */
export function stripSandboxedAccountProfile<T extends Record<string, unknown>>(account: T): T {
  const out: Record<string, unknown> = omitFields(account, SANDBOX_STRIPPED_ACCOUNT_FIELDS);
  if (isPlainRecord(account.details)) {
    const details = omitFields(account.details, SANDBOX_STRIPPED_ACCOUNT_DETAIL_FIELDS);
    if (Object.keys(details).length > 0) {
      out.details = details;
    } else {
      delete out.details;
    }
  }
  return out as T;
}

/** `fields`, and the router account's `prefix` when it is a name the owner gave it. */
function withOwnerPrefix(value: Record<string, unknown>, fields: readonly string[]): readonly string[] {
  return value.prefix === undefined || isArcRouterAccountName(value.prefix) ? fields : [...fields, "prefix"];
}

/** Strip router account label (sign-in email), ref (hash of auth file) and an owner-given prefix for a sandboxed caller. */
export function stripSandboxedRouterAccount<T extends Record<string, unknown>>(routerAccount: T): T {
  return omitFields(routerAccount, withOwnerPrefix(routerAccount, SANDBOX_STRIPPED_ROUTER_ACCOUNT_FIELDS));
}

/** Strip personal and provider-identifier fields from an `onboard.status` account row for a sandboxed caller. */
export function stripSandboxedAccountRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  if (isPlainRecord(row.routerAccount)) {
    out.routerAccount = stripSandboxedRouterAccount(row.routerAccount);
  }
  if (isPlainRecord(row.via)) {
    out.via = omitFields(row.via, withOwnerPrefix(row.via, SANDBOX_STRIPPED_VIA_FIELDS));
  }
  if (isPlainRecord(row.account)) {
    out.account = stripSandboxedAccountProfile(row.account);
  }
  if (isPlainRecord(row.machineSignIn)) {
    out.machineSignIn = omitFields(row.machineSignIn, SANDBOX_STRIPPED_MACHINE_SIGN_IN_FIELDS);
  }
  delete out.email;
  delete out.customName;
  delete out.endpointLocation;
  return out;
}

/** Strip the account's display name from a `providers.health` issue for a sandboxed caller. */
export function stripSandboxedIssue(issue: unknown): unknown {
  return isPlainRecord(issue) ? omitFields(issue, SANDBOX_STRIPPED_ISSUE_FIELDS) : issue;
}

/** Alias kept for existing callers; prefer `stripSandboxedAccountRow`. */
export const withoutAccountEmails = stripSandboxedAccountRow;
