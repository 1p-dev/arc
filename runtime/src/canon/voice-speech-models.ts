/**
 * The voice words that are not model ids: the `"narration"` model alias
 * `audio_say` takes, ElevenLabs' stability presets, and the reader for the
 * built-in voices a provider's live calls take (from its realtime row).
 *
 * The models themselves are the model catalogue's, each provider's default for
 * a purpose, read when asked (`curatedDefaultFor`):
 * - `speech`: spoken replies (live calls, and what `audio_say` renders with
 *   when the agent has no stored `ttsModel`; `voice_setup set_voice` stores it
 *   as the agent's `ttsModel`);
 * - `narration`: `audio_say`'s expressive route (`model: "narration"`) when the
 *   agent has no stored `narrationModel`;
 * - `realtime-transcription`: live-call transcription (`voice_setup` stores it
 *   as the agent's `sttModel`);
 * - `realtime-voice`: the speech-to-speech model a fast-voice call runs on
 *   (OpenAI Realtime, the agent's own switch, #821). Any other call only
 *   carries it as the model it could run on; it never chooses the mode.
 *
 * The reply default used to be spelled in three places that disagreed:
 * `voice_setup` and the live-call start wrote Flash, while `audio_say` fell
 * back to Turbo and its description named Turbo, which no configured agent
 * ever got (#802). Out-of-package copies (the Voice settings page's defaults,
 * the voice-bot's `voice_bot/speech_models.py`) are pinned to the catalogue by
 * `voice-speech-models.test.ts`.
 */

import type { VoiceDetail } from "../catalog/catalogue-format.js";
import { curatedDefaultFor, curatedKindModel } from "../catalog/curated-models.js";

/**
 * The voice a fast-voice call speaks with when the agent has no OpenAI voice
 * its Realtime model takes. OpenAI recommends marin and cedar for its current
 * Realtime models; the voices themselves are the model's catalogue row's
 * (`realtimeVoicesFor`).
 */
export const OPENAI_REALTIME_DEFAULT_VOICE = "marin";

/**
 * The providers a live call can listen and speak with: the ones the voice-bot
 * and the voice credential store support. Their `speech`, `transcription` and
 * `realtime` rows are the ones a call, `audio_say` and the Voice page use.
 */
export const VOICE_CALL_PROVIDERS: readonly string[] = ["elevenlabs", "openai"];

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

/**
 * The built-in voices a provider's live calls take: the voices of its realtime
 * model (the catalogue's `realtime-voice` default), read when asked. An agent
 * with fast voice on answers in its own voice from these, so they are the
 * voices its calls can speak with. Undefined for a provider with no realtime
 * model or no fixed voices (ElevenLabs voices come from the account's own library).
 */
export function realtimeVoicesFor(provider: string): string[] | undefined {
  const model = curatedDefaultFor(provider, "realtime-voice");
  const voices = model ? curatedKindModel("realtime", provider, model)?.voices : undefined;
  return voices ? [...voices] : undefined;
}

/**
 * What the provider states about each of those voices (the same row's
 * `voiceDetails`: gender, accent, description, use cases), keyed by voice id
 * and read when asked. A voice the provider states nothing about has no
 * entry; nothing is ever inferred from a voice's name. Empty when the row
 * states nothing, undefined when the provider has no realtime model.
 */
export function realtimeVoiceDetailsFor(provider: string): Record<string, VoiceDetail> | undefined {
  const model = curatedDefaultFor(provider, "realtime-voice");
  const row = model ? curatedKindModel("realtime", provider, model) : undefined;
  if (!row) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(row.voiceDetails ?? {}).map(([voice, detail]) => [
      voice,
      { ...detail, ...(detail.useCases ? { useCases: [...detail.useCases] } : {}) },
    ]),
  );
}
