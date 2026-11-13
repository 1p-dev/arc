/**
 * The voice words that are not model ids: the `"narration"` model alias
 * `audio_say` takes, ElevenLabs' stability presets, the reader for the
 * built-in voices a provider's live calls take (from its realtime row), the
 * socket each provider's live calls speak over (which speech rows a call can
 * use, from their `sockets`), and the voice settings a speech request may send
 * (from the row's `voiceSettings`).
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

import type { SpeechRow, SpeechSocket, VoiceDetail } from "../catalog/catalogue-format.js";
import { curatedDefaultFor, curatedKindDispatchId, curatedKindModel } from "../catalog/curated-models.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

const logVoice = createSubsystemLogger("voice");

/**
 * The voice a fast-voice call speaks with when the agent has no OpenAI voice
 * its Realtime model takes. OpenAI recommends marin and cedar for its current
 * Realtime models; the voices themselves are the model's catalogue row's
 * (`realtimeVoicesFor`).
 */
export const OPENAI_REALTIME_DEFAULT_VOICE = "marin";

/**
 * The voice each speech provider speaks with when nothing names one
 * (`audio_say` with no voice, the Voice settings page's first-run voice), and
 * the ElevenLabs voice a live call falls back to when the account's plan
 * refuses the agent's own voice.
 *
 * ElevenLabs: Alice (`Xb7hH8MSUJpSbSDYk0k2`), one of ElevenLabs' premade
 * voices, which every account holds and which a free plan renders through the
 * API (measured on a free account, 2026-10-03). It replaced Rachel
 * (`21m00Tcm4TlvDq8ikWAM`), once premade and assumed present on every account:
 * on that account Rachel was not among its voices, the id read as a Voice
 * Library voice, and a free plan refuses those (402 `paid_plan_required`), so
 * the default spoke nothing. OpenAI: alloy, one of its built-in voices.
 */
export const HOUSE_SPEECH_VOICES: Readonly<Record<string, string>> = {
  elevenlabs: "Xb7hH8MSUJpSbSDYk0k2",
  openai: "alloy",
};

/**
 * The providers a live call can listen and speak with: the ones the voice-bot
 * can build. Each speaks and listens on its provider's connection
 * (voice/connection.ts). Their `speech`, `transcription` and `realtime` rows
 * are the ones a call, `audio_say` and the Voice page use.
 */
export const VOICE_CALL_PROVIDERS: readonly string[] = ["elevenlabs", "openai"];

/**
 * The socket a live call streams each provider's spoken replies over: the one
 * the voice-bot speaks for it, where one bounds which speech rows a call can
 * use. ElevenLabs': the voice-bot's GuardedElevenLabsTTSService (pipecat's
 * ElevenLabsTTSService) opens `/v1/text-to-speech/{voice}/multi-stream-input`,
 * the Text to Speech socket. OpenAI has none here: its live replies go to its
 * HTTP speech endpoint, which takes every speech row. The catalogue says which
 * sockets each row is served on (`sockets`); this says which one our voice-bot
 * speaks, so it changes with the voice-bot, and `voice-speech-models.test.ts`
 * pins it to the voice-bot's source.
 */
export const LIVE_CALL_SPEECH_SOCKET: Readonly<Record<string, SpeechSocket>> = { elevenlabs: "text-to-speech" };

/**
 * True when a live call on `provider` can speak with `row`: the provider's
 * live socket is one the row is served on. A row that does not say
 * (`sockets` absent: unknown) is sent as it always was, and so is any row of
 * a provider whose calls no socket bounds.
 */
export function speaksOnLiveCalls(provider: string, row: Pick<SpeechRow, "sockets">): boolean {
  const key = provider.trim().toLowerCase();
  const socket = Object.hasOwn(LIVE_CALL_SPEECH_SOCKET, key) ? LIVE_CALL_SPEECH_SOCKET[key] : undefined;
  return socket === undefined || row.sockets === undefined || row.sockets.includes(socket);
}

/** Each (provider, model, dropped settings) logged once per process, so a busy channel does not repeat it. */
const loggedDroppedSettings = new Set<string>();

/**
 * The voice settings a request may send `model` on `provider`: `settings`
 * (keyed as the provider's request names them, ElevenLabs' `voice_settings`)
 * without the ones the model's catalogue row does not list in `voiceSettings`.
 * Anything dropped is logged, once per model and set. A row that lists none
 * (`voiceSettings` absent: unknown), or a model the catalogue does not know,
 * keeps every setting, as before. `model` may be a spelling or a superseded
 * id: the row is the one the request is sent as.
 */
export function speechVoiceSettingsToSend<T extends Record<string, unknown>>(
  provider: string,
  model: string,
  settings: T,
  caller: string,
): Partial<T> {
  const row = curatedKindModel("speech", provider, curatedKindDispatchId("speech", provider, model));
  const accepted = row?.voiceSettings;
  if (!accepted) {
    return settings;
  }
  const kept: Partial<T> = {};
  const dropped: string[] = [];
  for (const [name, value] of Object.entries(settings) as Array<[keyof T & string, T[keyof T & string]]>) {
    if ((accepted as readonly string[]).includes(name)) {
      kept[name] = value;
    } else if (value !== undefined) {
      dropped.push(name);
    }
  }
  const key = `${provider}/${row.id}:${dropped.join(",")}`;
  if (dropped.length > 0 && !loggedDroppedSettings.has(key)) {
    loggedDroppedSettings.add(key);
    logVoice.info(
      `${caller}: ${provider} ${row.id} takes only ${accepted.join(", ") || "no voice settings"}; not sending ${dropped.join(", ")}`,
    );
  }
  return kept;
}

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
