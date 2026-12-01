/**
 * An account row for the providers tool's `list` as a sandboxed session reads it: every account email taken out (S6,
 * review P2-1). The onboard.status rows carry the owner's own addresses: a derived router account's router label
 * (`routerAccount.label`, its email for a sign-in), an OAuth account's `account.email`, and a computer sign-in's
 * `machineSignIn.email`. A trusted agent reads them, as the operator does; a sandboxed session gets none, as #701 gates
 * `routerAccounts` and #706 the router labels on usage.status.
 */
export function withoutAccountEmails(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  const strip = (key: string, fields: readonly string[]) => {
    const value = row[key];
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return;
    }
    const rest: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    for (const field of fields) {
      delete rest[field];
    }
    out[key] = rest;
  };
  strip("routerAccount", ["label"]);
  strip("account", ["email"]);
  strip("machineSignIn", ["email", "emailUnchecked"]);
  delete out.email;
  return out;
}
