import {
  countWords,
  listLength,
  readAccountTestResponse,
  type ProviderAccountTest,
} from "player-one/plugin-sdk/account-test";

export const GROQ_ACCOUNT_TEST_METHOD = "Checked the key with Groq's /models";

/**
 * Test on a Groq account whose chat models have not been listed yet (a chat
 * test runs when they have): Groq's model list, which reads the key and spends
 * nothing.
 */
export function groqAccountTest(defaultBaseUrl: string): ProviderAccountTest {
  return async (ctx) => {
    const base = ctx.connection.baseUrl?.trim().replace(/\/+$/, "") || defaultBaseUrl;
    const response = await fetch(`${base}/models`, {
      headers: { Accept: "application/json", Authorization: `Bearer ${ctx.connection.apiKey}` },
      // Never followed: the key goes only to the address the connection names.
      redirect: "manual",
      signal: ctx.signal,
    });
    return readAccountTestResponse(response, {
      method: GROQ_ACCOUNT_TEST_METHOD,
      detail: (body) => {
        const count = listLength(body, "data");
        return count === undefined ? undefined : countWords(count, "model", "models");
      },
    });
  };
}
