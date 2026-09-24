/**
 * The voice words that are not model ids: the `"narration"` model alias
 * `audio_say` takes, and ElevenLabs' stability presets.
 *
 * The models themselves are the model catalogue's, each provider's default for
 * a purpose, read when asked (`curatedDefaultFor`):
 * - `speech`: spoken replies (live calls, and what `audio_say` renders with
 *   when the agent has no stored `ttsModel`; `voice_setup set_voice` stores it
 *   as the agent's `ttsModel`);
 * - `narration`: `audio_say`'s expressive route (`model: "narration"`) when the
 *   agent has no stored `narrationModel`;
 * - `realtime-transcription`: live-call transcription (`voice_setup` stores it
 *   as the agent's `sttModel`).
 *
 * The reply default used to be spelled in three places that disagreed:
 * `voice_setup` and the live-call start wrote Flash, while `audio_say` fell
 * back to Turbo and its description named Turbo, which no configured agent
 * ever got (#802). Out-of-package copies (the Voice settings page's defaults,
 * the voice-bot's env defaults) are pinned to the catalogue by
 * `voice-speech-models.test.ts`.
 */

/**
 * OpenAI's speech-to-speech model for the voice-bot's unified realtime path,
 * until the model catalogue carries realtime rows: then it is OpenAI's
 * `realtime-voice` default, and this goes. The voice-bot's copy is
 * `voice_bot/speech_models.py`, pinned by `voice-speech-models.test.ts`, whose
 * transcription constants are pinned to the catalogue's transcription rows.
 * OpenAI retires gpt-realtime on 20 January 2027 (#820).
 */
export const OPENAI_REALTIME_VOICE_MODELS = {
  conversation: "gpt-realtime",
} as const;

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
