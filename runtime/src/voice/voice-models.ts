import { speaksOnLiveCalls } from "../canon/voice-speech-models.js";
import {
  curatedDefaultFor,
  curatedKindDispatchId,
  curatedKindModel,
  curatedKindModels,
} from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { VoiceModelsConfig } from "../config/types.agent-defaults.js";

/**
 * The installation's voice models (`agents.defaults.voiceModels`, which Admin
 * > Voice writes): for each voice job, a model per voice provider, read between
 * an agent's own voice setting and the model catalogue's default. One owner for
 * the live call (voice.session.start), audio_say and Fast voice.
 *
 * A saved id is sent as the catalogue's current id for it, so a superseded one
 * runs on its successor with no config edit. One the provider no longer offers
 * for the job (a withdrawn id, or for live transcription a model that does not
 * stream) falls to the catalogue's default, as a stored pin does.
 */

export type VoiceModelPurpose = keyof VoiceModelsConfig;

/** The catalogue block each job's models live in. */
const KIND = {
  speech: "speech",
  narration: "speech",
  realtimeTranscription: "transcription",
  realtimeVoice: "realtime",
} as const;

/** The catalogue purpose whose default each job falls to. */
const CATALOGUE_PURPOSE = {
  speech: "speech",
  narration: "narration",
  realtimeTranscription: "realtime-transcription",
  realtimeVoice: "realtime-voice",
} as const;

/**
 * The current id of the model `id` names on `provider` for `purpose` (its row's
 * id, a spelling's row, or a superseded id's successor), or undefined when the
 * provider offers no such model for it. A live transcription model must stream.
 */
export function offeredVoiceModel(purpose: VoiceModelPurpose, provider: string, id: string): string | undefined {
  const kind = KIND[purpose];
  const row = curatedKindModel(kind, provider, curatedKindDispatchId(kind, provider, id));
  if (!row) {
    return undefined;
  }
  if (purpose === "realtimeTranscription" && !("realtime" in row && row.realtime)) {
    return undefined;
  }
  return row.id;
}

/**
 * The model `purpose` runs on for `provider` when the agent has none of its
 * own: the installation's pick for the provider, else the catalogue's default.
 * Read when asked, so a catalogue refresh or a config change applies at once.
 */
export function defaultVoiceModelFor(
  cfg: PlayerOneConfig | undefined,
  purpose: VoiceModelPurpose,
  provider: string,
): string | undefined {
  const saved = cfg?.agents?.defaults?.voiceModels?.[purpose]?.[provider]?.trim();
  const offered = saved ? offeredVoiceModel(purpose, provider, saved) : undefined;
  return offered ?? curatedDefaultFor(provider, CATALOGUE_PURPOSE[purpose]);
}

/**
 * The speech model a live call on `provider` speaks with. `named` is the one
 * the request or the agent names; without one, the installation's pick, else
 * the catalogue's `speech` default. It is sent as the catalogue's current id,
 * when a live call can speak with that row (`speaksOnLiveCalls`: the call's
 * socket serves it). A row the socket does not serve (one served only on a
 * socket the voice-bot does not speak) falls to the first that it does serve
 * of: the installation's pick, the catalogue's `speech` default, then the
 * provider's other speech rows in file order; `unfit` names the row it
 * replaced. An id the catalogue does not know is sent as written, as before.
 * `model` is undefined when nothing is named and there is no default, or when
 * no speech row of the provider can speak on a live call.
 */
export function liveCallSpeechModel(
  cfg: PlayerOneConfig | undefined,
  provider: string,
  named: string | undefined,
): { model?: string; unfit?: string } {
  const candidate = named?.trim() || defaultVoiceModelFor(cfg, "speech", provider);
  if (!candidate) {
    return {};
  }
  const id = curatedKindDispatchId("speech", provider, candidate);
  const row = curatedKindModel("speech", provider, id);
  if (!row) {
    return { model: id };
  }
  if (speaksOnLiveCalls(provider, row)) {
    return { model: row.id };
  }
  const fallbacks = [
    defaultVoiceModelFor(cfg, "speech", provider),
    curatedDefaultFor(provider, "speech"),
    ...curatedKindModels("speech", provider).map((entry) => entry.id),
  ];
  for (const fallback of fallbacks) {
    const fit = fallback ? curatedKindModel("speech", provider, fallback) : undefined;
    if (fit && speaksOnLiveCalls(provider, fit)) {
      return { model: fit.id, unfit: row.id };
    }
  }
  return { unfit: row.id };
}

/**
 * Why a config write's live transcription picks are refused: one line for each
 * provider whose pick changed and names no model that streams. An unchanged
 * pick is left alone, so a catalogue change never blocks an unrelated write.
 */
export function liveTranscriptionRefusals(
  previous: PlayerOneConfig | undefined,
  next: PlayerOneConfig | undefined,
): string[] {
  const before = previous?.agents?.defaults?.voiceModels?.realtimeTranscription ?? {};
  const after = next?.agents?.defaults?.voiceModels?.realtimeTranscription ?? {};
  return Object.entries(after).flatMap(([provider, id]) => {
    if (before[provider] === id || offeredVoiceModel("realtimeTranscription", provider, id) !== undefined) {
      return [];
    }
    const streams = curatedKindModels("transcription", provider)
      .filter((row) => "realtime" in row && row.realtime)
      .map((row) => row.id);
    return [
      `agents.defaults.voiceModels.realtimeTranscription.${provider}: ${id} is not a ${provider} model that streams, so a live call cannot listen with it` +
        (streams.length > 0 ? `; choose one of ${streams.join(", ")}` : ""),
    ];
  });
}
