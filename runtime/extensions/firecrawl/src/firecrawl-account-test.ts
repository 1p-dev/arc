import { readAccountTestResponse, type ProviderAccountTest } from "player-one/plugin-sdk/account-test";
import { connectionEndpoint, withTrustedWebSearchEndpoint } from "player-one/plugin-sdk/provider-web-search";
import { DEFAULT_FIRECRAWL_BASE_URL } from "./config.js";

export const FIRECRAWL_ACCOUNT_TEST_METHOD = "Checked the key with Firecrawl's /v2/team/credit-usage";

/** "1,234 credits left": what Firecrawl says the team has left. */
function creditsDetail(body: unknown): string | undefined {
  const remaining = (body as { data?: { remainingCredits?: unknown } } | undefined)?.data?.remainingCredits;
  return typeof remaining === "number" ? `${remaining.toLocaleString("en-US")} credits left` : undefined;
}

/**
 * Test on a Firecrawl account: Firecrawl's credit usage endpoint, which reads
 * the key's team and spends no credit, on the connection's endpoint with the
 * bearer header every Firecrawl call uses.
 */
export const testFirecrawlAccount: ProviderAccountTest = async (ctx) =>
  withTrustedWebSearchEndpoint(
    {
      url: `${connectionEndpoint(ctx.connection, DEFAULT_FIRECRAWL_BASE_URL)}/v2/team/credit-usage`,
      timeoutSeconds: ctx.timeoutSeconds,
      init: {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `Bearer ${ctx.connection.apiKey}` },
        signal: ctx.signal,
      },
    },
    (response) => readAccountTestResponse(response, { method: FIRECRAWL_ACCOUNT_TEST_METHOD, detail: creditsDetail }),
  );
