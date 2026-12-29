import type { SpeechRow, SpeechSocket, VoiceDetail } from "../catalog/catalogue-format.js";
/**
 * The voice words that are not model ids: the `"narration"` model alias
 * `audio_say` takes, ElevenLabs' stability presets, the reader for the
 * built-in voices a provider's live calls take (from its realtime row), the
 * sockets each provider's live calls speak over and the voice-bot capability
 * each needs (which speech rows a call can use, from their `sockets`), and the
 * voice settings a speech request may send (from the row's `voiceSettings`).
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
import { curatedDefaultFor, curatedKindDispatchId, curatedKindModel } from "../catalog/curated-models.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isProviderExtensionInstalled } from "./provider-extension-installed.js";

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
 * can build (its `build_stt_service` and `build_tts_service`, and the
 * providers its session check takes, pinned by `voice-speech-models.test.ts`).
 * Each speaks and listens on its provider's connection (voice/connection.ts).
 * Their `speech`, `transcription` and `realtime` rows are the ones a call and
 * the Voice page use. xAI is a call voice only (Frank, 2026-11-16): it speaks
 * and listens on its own sockets in a call, and is no speech provider for
 * spoken replies or `audio_say`, so its speech row speaks nowhere else.
 */
export const VOICE_CALL_PROVIDERS: readonly string[] = ["elevenlabs", "openai", "xai"];

/**
 * The provider a realtime call runs on when nothing else decides: OpenAI
 * Realtime, the one every voice-bot that runs realtime calls at all builds.
 * Another provider's realtime rows join the Realtime list only on a voice-bot
 * that announces it runs them (`REALTIME_PROVIDER_CAPABILITY`).
 */
export const FAST_VOICE_PROVIDER = "openai";

/**
 * The tunnel capability a voice-bot announces when it runs a realtime call on
 * xAI's speech-to-speech model (Grok's realtime API, Pipecat's
 * GrokRealtimeLLMService), with the same tools, opening, chat context and
 * end_call as on OpenAI.
 */
export const VOICE_TUNNEL_CAPABILITY_REALTIME_XAI = "realtime-xai-v1";

/**
 * The providers a realtime call can run on, each with the capability a
 * voice-bot must announce to run it; undefined is OpenAI's, which every
 * voice-bot that runs realtime calls builds.
 */
export const REALTIME_PROVIDER_CAPABILITY: Readonly<Record<string, string | undefined>> = {
  [FAST_VOICE_PROVIDER]: undefined,
  xai: VOICE_TUNNEL_CAPABILITY_REALTIME_XAI,
};

/** A realtime provider's own default voice: OpenAI's `marin`, and xAI's `eve`, the one its realtime API starts with. */
export const REALTIME_DEFAULT_VOICE: Readonly<Record<string, string>> = {
  [FAST_VOICE_PROVIDER]: OPENAI_REALTIME_DEFAULT_VOICE,
  xai: "eve",
};

/** The voice-call providers whose extension (or runtime-native key) is currently installed. */
export function installedVoiceCallProviders(): string[] {
  return VOICE_CALL_PROVIDERS.filter((provider) => isProviderExtensionInstalled(provider));
}

/** The realtime providers the connected voice-bot can run a call on, OpenAI first. */
export function realtimeCallProviders(supports: VoiceBotSupports = NO_VOICE_BOT_CAPABILITIES): string[] {
  return Object.entries(REALTIME_PROVIDER_CAPABILITY)
    .filter(
      ([provider, capability]) =>
        isProviderExtensionInstalled(provider) && (capability === undefined || supports(capability)),
    )
    .map(([provider]) => provider);
}

/**
 * The tunnel capability a voice-bot announces (`auth_ok`'s `capabilities`)
 * when it can stream ElevenLabs' replies over the Text to Dialogue socket, the
 * only one ElevenLabs serves Eleven v3, v4 and v4 Turbo on (the voice-bot's
 * GuardedElevenLabsDialogueTTSService). `voice_bot/wire.py` holds the
 * voice-bot's copy, pinned by `voice-speech-models.test.ts`.
 */
export const VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE = "elevenlabs-text-to-dialogue-v1";

/**
 * The tunnel capability a voice-bot announces when it gives a Fast voice
 * call's model the tools the runtime declares (`voice/fast-voice-tools.ts`)
 * and runs each over the tunnel (`control.tool`). Without it a Fast voice call
 * is offered no tools and told it has none, since a model told of tools its
 * voice-bot cannot run would promise work that never happens.
 */
export const VOICE_TUNNEL_CAPABILITY_FAST_VOICE_TOOLS = "fast-voice-tools-v1";

/**
 * The tunnel capability a voice-bot announces when it speaks a Fast voice
 * call's opening from the session ("Hi, I'm Fast Chat. I can check things
 * with Mai.") and replays the chat's recent part as the conversation's first
 * items. Without it the call is given neither, and the model introduces
 * itself in its first reply, since a model told the caller heard an opening,
 * or that it holds the chat, that its voice-bot never gave would say what is
 * not so.
 */
export const VOICE_TUNNEL_CAPABILITY_FAST_VOICE_CONTEXT = "fast-voice-context-v1";

/**
 * The tunnel capability a voice-bot announces when it runs a Fast voice
 * call's `end_call` itself: the model's own hang-up, after its goodbye, the
 * same end as the red button. Without it the tool is not offered and the
 * model is not told it can hang up.
 */
export const VOICE_TUNNEL_CAPABILITY_FAST_VOICE_END_CALL = "fast-voice-end-call-v1";

/**
 * The tunnel capability a voice-bot announces when it runs a realtime call's
 * `set_language` itself: once the agent agrees to the caller's request for
 * another language, the voice model switches the call to it, both its own
 * speech and the caller's transcription. Without it the tool is not offered
 * and the model is not told it can switch.
 */
export const VOICE_TUNNEL_CAPABILITY_FAST_VOICE_LANGUAGE = "fast-voice-language-v1";

/**
 * The tunnel capability a voice-bot announces when, after a call reconnects
 * while the agent was speaking, it asks for the rest of the reply itself and
 * speaks it (`voice/voice-resume.ts`, `VOICE_RESUME_HEADER`). Without it the
 * gateway starts that turn, and its reply is only written in the chat.
 */
export const VOICE_TUNNEL_CAPABILITY_VOICE_RESUME = "voice-resume-v1";

/**
 * The tunnel capability a voice-bot announces when it tells a realtime call's
 * caller the agent's mid-call updates (`voice/realtime-update.ts`): a reply the
 * agent gives on the call's chat that is not an answer the voice took from
 * `ask_agent`, such as a teammate's result or an answer that came after the
 * wait. Without it the reply is only written in the chat, and the voice model
 * is not told to expect updates.
 */
export const VOICE_TUNNEL_CAPABILITY_FAST_VOICE_UPDATE = "fast-voice-update-v1";

/** Whether the connected voice-bot announced a tunnel capability. */
export type VoiceBotSupports = (capability: string) => boolean;

/** A voice-bot that announced no capability: what every voice-bot can do, and the answer when none is connected. */
export const NO_VOICE_BOT_CAPABILITIES: VoiceBotSupports = () => false;

/** A socket a live call can stream a provider's replies over, and what the voice-bot must announce to speak it. */
export type LiveCallSpeechSocket = { socket: SpeechSocket; capability?: string };

/**
 * The sockets a live call can stream each provider's spoken replies over, in
 * the order a call prefers them: each a socket the voice-bot speaks for the
 * provider, with the tunnel capability a voice-bot announces when it speaks
 * it (none: every voice-bot does). ElevenLabs': the Text to Speech socket
 * (`/v1/text-to-speech/{voice}/multi-stream-input`, the voice-bot's
 * GuardedElevenLabsTTSService), then the Text to Dialogue socket
 * (`/v1/text-to-dialogue/multi-stream-input`), which only a voice-bot
 * announcing VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE speaks: an older one
 * keeps replacing a row served only there (`liveCallSpeechModel`). OpenAI has
 * none here: the voice-bot speaks its live replies over the Realtime API with
 * one model of its own (`OPENAI_REPLY_TTS`), whichever speech row is named. The catalogue says which sockets each row is served on
 * (`sockets`); this says which ones our voice-bot speaks, so it changes with
 * the voice-bot, and `voice-speech-models.test.ts` pins it to the voice-bot's
 * source.
 */
export const LIVE_CALL_SPEECH_SOCKET: Readonly<Record<string, readonly LiveCallSpeechSocket[]>> = {
  elevenlabs: [
    { socket: "text-to-speech" },
    { socket: "text-to-dialogue", capability: VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE },
  ],
};

/**
 * The socket a live call on `provider` streams `row` over, given what the
 * connected voice-bot announced (`supports`): the first of the provider's live
 * sockets the voice-bot speaks and the row is served on. `null` when there is
 * none, so a call cannot speak with the row. A row that does not say
 * (`sockets` absent: unknown) goes over the first socket, as it always did.
 * Undefined for a provider whose calls no socket bounds.
 */
export function liveCallSocketFor(
  provider: string,
  row: Pick<SpeechRow, "sockets">,
  supports: VoiceBotSupports = NO_VOICE_BOT_CAPABILITIES,
): SpeechSocket | null | undefined {
  const key = provider.trim().toLowerCase();
  const entries = Object.hasOwn(LIVE_CALL_SPEECH_SOCKET, key) ? LIVE_CALL_SPEECH_SOCKET[key] : undefined;
  if (!entries) {
    return undefined;
  }
  const spoken = entries
    .filter((entry) => !entry.capability || supports(entry.capability))
    .map((entry) => entry.socket);
  if (row.sockets === undefined) {
    return spoken[0];
  }
  return spoken.find((socket) => row.sockets?.includes(socket)) ?? null;
}

/**
 * True when a live call on `provider` can speak with `row`: one of the
 * provider's live sockets the connected voice-bot speaks serves it
 * (`liveCallSocketFor`). A row that does not say is sent as it always was, and
 * so is any row of a provider whose calls no socket bounds.
 */
export function speaksOnLiveCalls(
  provider: string,
  row: Pick<SpeechRow, "sockets">,
  supports: VoiceBotSupports = NO_VOICE_BOT_CAPABILITIES,
): boolean {
  return liveCallSocketFor(provider, row, supports) !== null;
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
