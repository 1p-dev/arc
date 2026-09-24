/**
 * The speech-to-text model each voice provider transcribes a live call with
 * when nothing more specific is set (`stt`).
 *
 * The speech models are the model catalogue's, read when asked:
 * `curatedDefaultFor(provider, "speech")` for spoken replies (live calls, and
 * what `audio_say` renders with when the agent has no stored `ttsModel`;
 * `voice_setup set_voice` stores it as the agent's `ttsModel`), and
 * `curatedDefaultFor(provider, "narration")` for `audio_say`'s expressive route
 * (`model: "narration"`) when the agent has no stored `narrationModel`.
 *
 * The reply default used to be spelled in three places that disagreed:
 * `voice_setup` and the live-call start wrote Flash, while `audio_say` fell
 * back to Turbo and its description named Turbo, which no configured agent
 * ever got (#802). Out-of-package copies (the Voice settings page's defaults,
 * the voice-bot's env defaults) are pinned to the catalogue by
 * `voice-speech-models.test.ts`.
 */

export type VoiceSpeechProvider = "elevenlabs" | "openai";
export type VoiceSpeechPurpose = "stt";

export const VOICE_SPEECH_MODELS: Readonly<Record<VoiceSpeechProvider, Readonly<Record<VoiceSpeechPurpose, string>>>> =
  {
    elevenlabs: { stt: "scribe_v2_realtime" },
    openai: { stt: "gpt-4o-mini-transcribe" },
  };

/** The `audio_say` `model` value that asks for the agent's narration model. */
export const NARRATION_MODEL_ALIAS = "narration";

export function isNarrationModelAlias(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === NARRATION_MODEL_ALIAS;
}

/**
 * ElevenLabs' stability presets, named as ElevenLabs names them for its v3 model,
 * and the `voice_settings.stability` value each is. Creative is the most
 * expressive and can hallucinate; Natural stays closest to the voice's
 * recording; Robust is the steadiest and follows the least direction, so audio
 * tags do most on Creative or Natural. Lower stability means a broader
 * emotional range on every ElevenLabs model. The v3 model is reported to refuse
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
