import { curatedDefaultFor } from "player-one/plugin-sdk/curated-models";
import {
  transcribeOpenAiCompatibleAudio,
  type MediaUnderstandingProvider,
} from "player-one/plugin-sdk/media-understanding";

const DEFAULT_MISTRAL_AUDIO_BASE_URL = "https://api.mistral.ai/v1";

export const mistralMediaUnderstandingProvider: MediaUnderstandingProvider = {
  id: "mistral",
  capabilities: ["audio"],
  transcribeAudio: async (req) =>
    await transcribeOpenAiCompatibleAudio({
      ...req,
      baseUrl: req.baseUrl ?? DEFAULT_MISTRAL_AUDIO_BASE_URL,
      defaultBaseUrl: DEFAULT_MISTRAL_AUDIO_BASE_URL,
      defaultModel: curatedDefaultFor("mistral", "transcription"),
    }),
};
