import {
  countWords,
  listLength,
  readAccountTestResponse,
  type ProviderAccountTest,
} from "player-one/plugin-sdk/account-test";
import { DEFAULT_DEEPGRAM_AUDIO_BASE_URL } from "./audio.js";

export const DEEPGRAM_ACCOUNT_TEST_METHOD = "Checked the key with Deepgram's /v1/projects";

/**
 * Test on a Deepgram account: the projects the key belongs to, which reads
 * the key and spends nothing, on the connection's endpoint (its region's)
 * with the `Token` header a transcription uses.
 */
export const testDeepgramAccount: ProviderAccountTest = async (ctx) => {
  const base = ctx.connection.baseUrl?.trim().replace(/\/+$/, "") || DEFAULT_DEEPGRAM_AUDIO_BASE_URL;
  const response = await fetch(`${base}/projects`, {
    headers: { Accept: "application/json", Authorization: `Token ${ctx.connection.apiKey}` },
    // Never followed: the key goes only to the address the connection names.
    redirect: "manual",
    signal: ctx.signal,
  });
  return readAccountTestResponse(response, {
    method: DEEPGRAM_ACCOUNT_TEST_METHOD,
    detail: (body) => {
      const count = listLength(body, "projects");
      return count === undefined ? undefined : countWords(count, "project", "projects");
    },
  });
};
