/**
 * Which speech model each voice provider uses when nothing more specific is
 * set, by purpose.
 *
 * - `stt`: live-call transcription.
 * - `reply`: spoken replies, where latency matters: live calls, and what
 *   `audio_say` renders with when the agent has no stored `ttsModel`.
 *   `voice_setup set_voice` stores this value as the agent's `ttsModel`.
 * - `narration`: `audio_say`'s expressive route (`model: "narration"`) when the
 *   agent has no stored `narrationModel`: narration, voiceover, emphasis and
 *   emotion, where delivery matters more than latency. ElevenLabs' `eleven_v3`
 *   follows inline audio tags and is not meant for real-time use; Flash is.
 *
 * The reply default used to be spelled in three places that disagreed:
 * `voice_setup` and the live-call start wrote Flash, while `audio_say` fell
 * back to Turbo and its description named Turbo, which no configured agent
 * ever got (#802). Out-of-package copies (the Voice settings page's defaults,
 * the voice-bot's env default) are pinned by `voice-speech-models.test.ts`.
 * `oc_tts` for messaging channels is configured separately
 * (`messages.tts.elevenlabs.modelId`, `tts/tts.ts`) and is not a voice default.
 */

export type VoiceSpeechProvider = "elevenlabs" | "openai";
export type VoiceSpeechPurpose = "stt" | "reply" | "narration";

export const VOICE_SPEECH_MODELS: Readonly<Record<VoiceSpeechProvider, Readonly<Record<VoiceSpeechPurpose, string>>>> =
  {
    elevenlabs: { stt: "scribe_v2_realtime", reply: "eleven_flash_v2_5", narration: "eleven_v3" },
    // OpenAI has no separate expressive speech model on this path.
    openai: { stt: "gpt-4o-mini-transcribe", reply: "gpt-4o-mini-tts", narration: "gpt-4o-mini-tts" },
  };

/**
 * OpenAI Realtime in the voice-bot. A chained call's transcription session
 * uses server VAD, which gpt-live-transcribe does not support, so it takes
 * only `serverVadTranscription` and otherwise falls back to
 * `VOICE_SPEECH_MODELS.openai.stt`. The unified speech-to-speech path talks
 * to `conversation` and transcribes the caller with `inputTranscription`.
 * OpenAI retires gpt-realtime on 20 January 2027 and these transcription
 * models on 26 February 2027 (#819, #820); the model catalogue's speech rows
 * will own them. The voice-bot's copy is `voice_bot/speech_models.py`, pinned
 * by `voice-speech-models.test.ts`.
 */
export const OPENAI_REALTIME_VOICE_MODELS = {
  conversation: "gpt-realtime",
  inputTranscription: "gpt-4o-mini-transcribe",
  serverVadTranscription: ["gpt-4o-transcribe", "gpt-4o-mini-transcribe", "whisper-1"],
} as const;

/**
 * The voices an OpenAI Realtime session speaks with, and the one a fast-voice
 * call uses when the agent has no OpenAI voice of its own. OpenAI recommends
 * marin and cedar for its current Realtime models.
 */
export const OPENAI_REALTIME_VOICES = [
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
  "marin",
  "cedar",
] as const;
export const OPENAI_REALTIME_DEFAULT_VOICE = "marin";

/** The `audio_say` `model` value that asks for the agent's narration model. */
export const NARRATION_MODEL_ALIAS = "narration";

export function isNarrationModelAlias(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === NARRATION_MODEL_ALIAS;
}

/**
 * ElevenLabs' stability presets, named as ElevenLabs names them for eleven_v3,
 * and the `voice_settings.stability` value each is. Creative is the most
 * expressive and can hallucinate; Natural stays closest to the voice's
 * recording; Robust is the steadiest and follows the least direction, so audio
 * tags do most on Creative or Natural. Lower stability means a broader
 * emotional range on every ElevenLabs model. eleven_v3 is reported to refuse
 * any other value (`invalid_ttd_stability`, "Must be one of: [0.0, 0.5, 1.0]").
 * Nothing sets a stability by default: unset, the voice's stored setting
 * applies, and which preset suits a voice is found by listening.
 */
export const ELEVENLABS_STABILITY_PRESETS = { creative: 0, natural: 0.5, robust: 1 } as const;

/** The default model for a provider and purpose, or undefined for a provider this table does not know. */
export function defaultVoiceSpeechModel(provider: string, purpose: VoiceSpeechPurpose): string | undefined {
  const key = provider.trim().toLowerCase();
  return key === "elevenlabs" || key === "openai" ? VOICE_SPEECH_MODELS[key][purpose] : undefined;
}
