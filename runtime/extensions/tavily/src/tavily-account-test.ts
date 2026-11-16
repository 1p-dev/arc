import { readAccountTestResponse, type ProviderAccountTest } from "player-one/plugin-sdk/account-test";
import { connectionEndpoint, withTrustedWebSearchEndpoint } from "player-one/plugin-sdk/provider-web-search";
import { DEFAULT_TAVILY_BASE_URL } from "./config.js";

export const TAVILY_ACCOUNT_TEST_METHOD = "Checked the key with Tavily's /usage";

type TavilyUsage = { key?: { usage?: unknown; limit?: unknown }; account?: { current_plan?: unknown } };

/** "Plan Bootstrap, 12 credits used this month": what Tavily says the key has used, as far as it says. */
function usageDetail(body: unknown): string | undefined {
  const usage = body as TavilyUsage | undefined;
  const plan = typeof usage?.account?.current_plan === "string" ? usage.account.current_plan.trim() : "";
  const used = typeof usage?.key?.usage === "number" ? usage.key.usage : undefined;
  const parts = [plan ? `Plan ${plan}` : "", used === undefined ? "" : `${used.toLocaleString("en-US")} credits used`];
  return parts.filter(Boolean).join(", ") || undefined;
}

/**
 * Test on a Tavily account: Tavily's usage endpoint, which reads the key and
 * its plan and spends no credit, on the connection's endpoint with the bearer
 * header every Tavily call uses.
 */
export const testTavilyAccount: ProviderAccountTest = async (ctx) =>
  withTrustedWebSearchEndpoint(
    {
      url: `${connectionEndpoint(ctx.connection, DEFAULT_TAVILY_BASE_URL)}/usage`,
      timeoutSeconds: ctx.timeoutSeconds,
      init: {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `Bearer ${ctx.connection.apiKey}` },
        signal: ctx.signal,
      },
    },
    (response) => readAccountTestResponse(response, { method: TAVILY_ACCOUNT_TEST_METHOD, detail: usageDetail }),
  );
