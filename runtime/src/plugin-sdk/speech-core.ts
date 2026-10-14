// Shared speech-provider implementation helpers for bundled and third-party plugins.

export type { SpeechProviderPlugin } from "../plugins/types.js";
export type { SpeechVoiceOption } from "../tts/provider-types.js";

export {
  edgeTTS,
  elevenLabsTTS,
  inferEdgeExtension,
  openaiTTS,
  openaiTtsModels,
  openaiTtsVoices,
  parseTtsDirectives,
} from "../tts/tts-core.js";

export { resolvePreferredPlayerOneTmpDir } from "../infra/tmp-player-one-dir.js";
export { isVoiceCompatibleAudio } from "../media/audio.js";

// One-release aliases of the SDK-exported Player One* names renamed by the
// identifier pass (operator ruling 2, 2026-09-02, PLAN §4). The measurement
// found no out-of-repo consumer; belt-and-braces only. They die at the cut
// with the player-one/plugin-sdk specifier (R9). Marker lines are skipped by
// the rename tool's identifier mode.
