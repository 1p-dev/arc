import { curatedDefaultFor } from "player-one/plugin-sdk/curated-models";
import {
  transcribeOpenAiCompatibleAudio,
  type MediaUnderstandingProvider,
} from "player-one/plugin-sdk/media-understanding";
import { groqAccountTest } from "./account-test.js";

const DEFAULT_GROQ_AUDIO_BASE_URL = "https://api.groq.com/openai/v1";

export const groqMediaUnderstandingProvider: MediaUnderstandingProvider = {
  id: "groq",
  capabilities: ["audio"],
  transcribeAudio: (req) =>
    transcribeOpenAiCompatibleAudio({
      ...req,
      baseUrl: req.baseUrl ?? DEFAULT_GROQ_AUDIO_BASE_URL,
      defaultBaseUrl: DEFAULT_GROQ_AUDIO_BASE_URL,
      defaultModel: curatedDefaultFor("groq", "transcription"),
      verboseJson: true,
    }),
  testAccount: groqAccountTest(DEFAULT_GROQ_AUDIO_BASE_URL),
};
