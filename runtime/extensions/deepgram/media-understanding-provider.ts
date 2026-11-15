import type { MediaUnderstandingProvider } from "player-one/plugin-sdk/media-understanding";
import { testDeepgramAccount } from "./account-test.js";
import { transcribeDeepgramAudio } from "./audio.js";

export const deepgramMediaUnderstandingProvider: MediaUnderstandingProvider = {
  id: "deepgram",
  capabilities: ["audio"],
  transcribeAudio: transcribeDeepgramAudio,
  testAccount: testDeepgramAccount,
};
