import {
  countWords,
  readAccountTestResponse,
  type AccountTestFailure,
  type ProviderAccountTest,
} from "player-one/plugin-sdk/account-test";
import { connectionEndpoint, withTrustedWebSearchEndpoint } from "player-one/plugin-sdk/provider-web-search";

/** Brave's API root when the connection names none. */
const BRAVE_DEFAULT_BASE_URL = "https://api.search.brave.com/res/v1";

export const BRAVE_ACCOUNT_TEST_METHOD = "Ran a 1-result Brave search";

/**
 * Brave answers a refused key with 422 and its own code, not 401 or 403, so
 * the code says it was the key. Brave's codes, not its words, are read.
 */
const BRAVE_KEY_CODES = new Set(["SUBSCRIPTION_TOKEN_INVALID", "SUBSCRIPTION_NOT_FOUND", "MISSING_SUBSCRIPTION_TOKEN"]);

function braveFailure(_status: number, body: unknown): AccountTestFailure | undefined {
  const code = (body as { error?: { code?: unknown } } | undefined)?.error?.code;
  if (typeof code !== "string") {
    return undefined;
  }
  if (BRAVE_KEY_CODES.has(code)) {
    return "auth";
  }
  return code === "RATE_LIMITED" ? "rate_limit" : code === "USAGE_LIMIT_EXCEEDED" ? "billing" : undefined;
}

/**
 * Test on a Brave Search account. Brave's API has no free call that reads the
 * key (no account or usage endpoint), so the cheapest real call of its kind:
 * one web search for one result, on the same endpoint and with the same
 * header a search uses. It counts as one query against the plan.
 */
export const testBraveAccount: ProviderAccountTest = async (ctx) => {
  const url = new URL(`${connectionEndpoint(ctx.connection, BRAVE_DEFAULT_BASE_URL)}/web/search`);
  url.searchParams.set("q", "brave search");
  url.searchParams.set("count", "1");
  return withTrustedWebSearchEndpoint(
    {
      url: url.toString(),
      timeoutSeconds: ctx.timeoutSeconds,
      init: {
        method: "GET",
        headers: { Accept: "application/json", "X-Subscription-Token": ctx.connection.apiKey },
        signal: ctx.signal,
      },
    },
    (response) =>
      readAccountTestResponse(response, {
        method: BRAVE_ACCOUNT_TEST_METHOD,
        reasonFor: braveFailure,
        detail: (body) => {
          const results = (body as { web?: { results?: unknown } } | undefined)?.web?.results;
          return Array.isArray(results) ? countWords(results.length, "result", "results") : undefined;
        },
      }),
  );
};
