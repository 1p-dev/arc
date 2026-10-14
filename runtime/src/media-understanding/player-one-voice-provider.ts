import { PLAYER_ONE_VOICE_PROVIDER_ID, PLAYER_ONE_VOICE_UPSTREAM_BASE_URL } from "../canon/player-one-voice.js";
import { curatedDefaultFor } from "../catalog/curated-models.js";
import { transcribeOpenAiCompatibleAudio } from "./openai-compatible-audio.js";
import type { MediaUnderstandingProvider } from "./types.js";

/**
 * Player One Provider's transcriber (canon/player-one-voice.ts): the platform's key, which
 * the media runner resolves from the `player-one-voice` auth profile, sent to Groq's
 * speech-to-text endpoint with the catalogue's `player-one-voice` transcription
 * default. Audio only: it describes nothing and runs no chat.
 */
export const playerOneVoiceMediaUnderstandingProvider: MediaUnderstandingProvider = {
  id: PLAYER_ONE_VOICE_PROVIDER_ID,
  capabilities: ["audio"],
  transcribeAudio: async (req) =>
    await transcribeOpenAiCompatibleAudio({
      ...req,
      // The platform's endpoint, whatever a config row says: the key is for it alone.
      baseUrl: PLAYER_ONE_VOICE_UPSTREAM_BASE_URL,
      defaultBaseUrl: PLAYER_ONE_VOICE_UPSTREAM_BASE_URL,
      defaultModel: curatedDefaultFor(PLAYER_ONE_VOICE_PROVIDER_ID, "transcription"),
    }),
};
