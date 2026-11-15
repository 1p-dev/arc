import {
  countWords,
  listLength,
  readAccountTestResponse,
  type ProviderAccountTest,
} from "player-one/plugin-sdk/account-test";

export const ELEVENLABS_ACCOUNT_TEST_METHOD = "Listed its voices with ElevenLabs' /v1/voices";

/**
 * Test on an ElevenLabs account: its voice list, the same call the voice
 * pickers make, which reads the key and spends no characters.
 */
export const testElevenLabsAccount: ProviderAccountTest = async (ctx) => {
  const base = ctx.connection.baseUrl?.trim().replace(/\/+$/, "") || "https://api.elevenlabs.io";
  const response = await fetch(`${base}/v1/voices`, {
    headers: { Accept: "application/json", "xi-api-key": ctx.connection.apiKey },
    // Never followed: fetch keeps a custom key header across a redirect to another host.
    redirect: "manual",
    signal: ctx.signal,
  });
  return readAccountTestResponse(response, {
    method: ELEVENLABS_ACCOUNT_TEST_METHOD,
    detail: (body) => {
      const count = listLength(body, "voices");
      return count === undefined ? undefined : countWords(count, "voice", "voices");
    },
  });
};
