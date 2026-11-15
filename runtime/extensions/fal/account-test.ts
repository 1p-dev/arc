import { readAccountTestResponse, type ProviderAccountTest } from "player-one/plugin-sdk/account-test";

/** fal's own endpoints: where a generation goes by default, and the platform API that reads an account. */
const FAL_RUN_ORIGIN = "https://fal.run";
const FAL_BILLING_URL = "https://api.fal.ai/v1/account/billing";

export const FAL_ACCOUNT_TEST_METHOD = "Checked the key with fal's /v1/account/billing";

/** "Balance 24.50 USD": what fal says the account has left, when the key may read it. */
function balanceDetail(body: unknown): string | undefined {
  const credits = (body as { credits?: { current_balance?: unknown; currency?: unknown } } | undefined)?.credits;
  if (typeof credits?.current_balance !== "number") {
    return undefined;
  }
  const currency = typeof credits.currency === "string" ? ` ${credits.currency}` : "";
  return `Balance ${credits.current_balance.toFixed(2)}${currency}`;
}

/**
 * Test on a fal account: fal's account endpoint, which reads the key and
 * spends nothing. A generation costs money and fal has no free call on its
 * generation host, so the check goes to fal's platform API; only for a
 * connection on fal's own address, since a key for an endpoint of the
 * operator's own belongs only there (that connection's address is checked
 * instead). fal answers 401 for a key it does not know, and 403 with its own
 * `authorization_error` for a key it knows that may not read billing (its API
 * preset keys), which proves the key all the same; any other 403 fails.
 */
export const testFalAccount: ProviderAccountTest = async (ctx) => {
  const base = ctx.connection.baseUrl?.trim().replace(/\/+$/, "");
  if (base && base !== FAL_RUN_ORIGIN) {
    return undefined;
  }
  const response = await fetch(`${FAL_BILLING_URL}?expand=credits`, {
    headers: { Accept: "application/json", Authorization: `Key ${ctx.connection.apiKey}` },
    // Never followed: the key goes only to fal's own platform API.
    redirect: "manual",
    signal: ctx.signal,
  });
  return readAccountTestResponse(response, {
    method: FAL_ACCOUNT_TEST_METHOD,
    detail: balanceDetail,
    accept: (status, body) =>
      status === 403 && (body as { error?: { type?: unknown } } | undefined)?.error?.type === "authorization_error"
        ? "fal recognised the key; it may not read billing"
        : undefined,
  });
};
