import { transcribeFirstAudio as transcribeFirstAudioImpl } from "player-one/plugin-sdk/media-runtime";

type TranscribeFirstAudio = typeof import("player-one/plugin-sdk/media-runtime").transcribeFirstAudio;

export async function transcribeFirstAudio(
  ...args: Parameters<TranscribeFirstAudio>
): ReturnType<TranscribeFirstAudio> {
  return await transcribeFirstAudioImpl(...args);
}
