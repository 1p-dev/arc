import { countWords, readAccountTestResponse, type ProviderAccountTest } from "player-one/plugin-sdk/account-test";
import { connectionEndpoint, withTrustedWebSearchEndpoint } from "player-one/plugin-sdk/provider-web-search";

const EXA_DEFAULT_BASE_URL = "https://api.exa.ai";

export const EXA_ACCOUNT_TEST_METHOD = "Ran a 1-result Exa search";

/**
 * Test on an Exa account. Exa's API has no free call that reads the key, so
 * the cheapest real call of its kind: one keyword search for one result with
 * no page contents, on the endpoint and with the header a search uses.
 */
export const testExaAccount: ProviderAccountTest = async (ctx) =>
  withTrustedWebSearchEndpoint(
    {
      url: `${connectionEndpoint(ctx.connection, EXA_DEFAULT_BASE_URL)}/search`,
      timeoutSeconds: ctx.timeoutSeconds,
      init: {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "x-api-key": ctx.connection.apiKey,
          "x-exa-integration": "player-one",
        },
        body: JSON.stringify({ query: "exa search", numResults: 1, type: "fast" }),
        signal: ctx.signal,
      },
    },
    (response) =>
      readAccountTestResponse(response, {
        method: EXA_ACCOUNT_TEST_METHOD,
        detail: (body) => {
          const results = (body as { results?: unknown } | undefined)?.results;
          return Array.isArray(results) ? countWords(results.length, "result", "results") : undefined;
        },
      }),
  );
