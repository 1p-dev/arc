/**
 * Sanitize provider account rows and identity profiles for sandboxed sessions (`providers` `list` and `whoami`).
 *
 * `onboard.status` rows carry the owner's personal details and provider-side identifiers: an OAuth or virtual
 * account's `email`, `name`, `orgName`, `accountId`, `userId`, `accountUserId`, and identifying keys inside `details`
 * (`displayName`, `organizationUuid`, `accountId`, `userId`, `accountUserId`, `preferredUsername`, `viaRef`, `email`),
 * a derived router account's `routerAccount.label` / `routerAccount.ref` and `via.ref`, and a computer sign-in's
 * `machineSignIn.email`. Trusted agents read them as the operator does; sandboxed callers receive none of them.
 *
 * Note on `details`: `account.details` is a verbatim per-provider escape hatch stripped here via a deny-list covering
 * every current writer (`anthropic-subscription`, `openai-codex`, `xai-subscription`, and `cliproxy` `vendor-usage`).
 * Any new provider that writes personal or identifying keys into `details` must add them to
 * `SANDBOX_STRIPPED_ACCOUNT_DETAIL_FIELDS`.
 *
 * Note on `providers` `list` profile ids: id-taking `providers` actions address rows by profile id; `whoami` withholds `accountId` and `accountOverride` when sandboxed.
 */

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
const SANDBOX_STRIPPED_MACHINE_SIGN_IN_FIELDS = ["email", "emailUnchecked"] as const;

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

/** Strip router account label (sign-in email) and ref (hash of auth file) for a sandboxed caller. */
export function stripSandboxedRouterAccount<T extends Record<string, unknown>>(routerAccount: T): T {
  return omitFields(routerAccount, SANDBOX_STRIPPED_ROUTER_ACCOUNT_FIELDS);
}

/** Strip personal and provider-identifier fields from an `onboard.status` account row for a sandboxed caller. */
export function stripSandboxedAccountRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  if (isPlainRecord(row.routerAccount)) {
    out.routerAccount = stripSandboxedRouterAccount(row.routerAccount);
  }
  if (isPlainRecord(row.via)) {
    out.via = omitFields(row.via, SANDBOX_STRIPPED_VIA_FIELDS);
  }
  if (isPlainRecord(row.account)) {
    out.account = stripSandboxedAccountProfile(row.account);
  }
  if (isPlainRecord(row.machineSignIn)) {
    out.machineSignIn = omitFields(row.machineSignIn, SANDBOX_STRIPPED_MACHINE_SIGN_IN_FIELDS);
  }
  delete out.email;
  return out;
}

/** Alias kept for existing callers; prefer `stripSandboxedAccountRow`. */
export const withoutAccountEmails = stripSandboxedAccountRow;
