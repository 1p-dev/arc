import type { ProviderAccountTest } from "../agents/providers/account-test/contract.js";
import { countWords, listLength, readAccountTestResponse } from "../agents/providers/account-test/http.js";
import { PLAYER_ONE_VOICE_PROVIDER_ID, PLAYER_ONE_VOICE_UPSTREAM_BASE_URL } from "../canon/player-one-voice.js";
import { curatedDefaultFor } from "../catalog/curated-models.js";
import { transcribeOpenAiCompatibleAudio } from "./openai-compatible-audio.js";
import type { MediaUnderstandingProvider } from "./types.js";

/**
 * Player One Voice's transcriber (canon/player-one-voice.ts): the platform's key, which
 * the media runner resolves from the `player-one-voice` auth profile, sent to Groq's
 * speech-to-text endpoint with the catalogue's `player-one-voice` transcription
 * default. Audio only: it describes nothing and runs no chat.
 */
export const PLAYER_ONE_VOICE_ACCOUNT_TEST_METHOD =
  "Checked the platform's transcription key with its provider's model list (no audio sent, nothing billed)";

/**
 * Test on the Player One Voice row (T-1207): the provider has no chat model and no address of its own on record, so
 * without this the Test fell to the address check and said "Arc knows no address". It reads the model list on the
 * platform's endpoint with the platform key, which proves the key and spends nothing: a refused key fails as `auth`,
 * a throttled one as `rate_limit`. The key goes only to the platform's endpoint, never to a connection's address, the
 * same rule the transcriber keeps, and a redirect is never followed.
 */
export function playerOneVoiceAccountTest(fetchFn: typeof fetch = fetch): ProviderAccountTest {
  return async (ctx) => {
    const authorization = `Bearer ${ctx.connection.apiKey}`; // secret-scan-ok: the seam's key passed on, no literal
    const response = await fetchFn(`${PLAYER_ONE_VOICE_UPSTREAM_BASE_URL}/models`, {
      headers: { Accept: "application/json", Authorization: authorization },
      redirect: "manual",
      signal: ctx.signal,
    });
    return readAccountTestResponse(response, {
      method: PLAYER_ONE_VOICE_ACCOUNT_TEST_METHOD,
      detail: (body) => {
        const count = listLength(body, "data");
        return count === undefined ? undefined : `The key works (${countWords(count, "model", "models")} listed)`;
      },
    });
  };
}

export const playerOneVoiceMediaUnderstandingProvider: MediaUnderstandingProvider = {
  id: PLAYER_ONE_VOICE_PROVIDER_ID,
  capabilities: ["audio"],
  testAccount: playerOneVoiceAccountTest(),
  transcribeAudio: async (req) =>
    await transcribeOpenAiCompatibleAudio({
      ...req,
      // The platform's endpoint, whatever a config row says: the key is for it alone.
      baseUrl: PLAYER_ONE_VOICE_UPSTREAM_BASE_URL,
      defaultBaseUrl: PLAYER_ONE_VOICE_UPSTREAM_BASE_URL,
      defaultModel: curatedDefaultFor(PLAYER_ONE_VOICE_PROVIDER_ID, "transcription"),
    }),
};
