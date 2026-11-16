import { logKindRouteDecision } from "../../agents/routing/decision-log.js";
import type { KindOrder } from "../../agents/routing/kind-resolver.js";
import { VOICE_CALL_PROVIDERS } from "../../canon/voice-speech-models.js";
import {
  curatedKindDispatchId,
  curatedKindModel,
  curatedKindModels,
  curatedKindProviders,
  curatedKindSuccessor,
} from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { callSpeakingKindOrder } from "../call-speaking-order.js";
import type { AgentVoiceConfig } from "../config.js";
import { chooseLiveVoiceProvider, liveVoiceOfferedOnly, liveVoiceRowAllowed } from "../live-voice-kind.js";
import { hasOwnSpeakingVoice } from "../own-voice.js";
import { defaultVoiceModelFor } from "../voice-models.js";
import type { InferredListening } from "./call-listening.js";

/**
 * Which provider a live call listens and speaks on, and the level that decided
 * it, in the order `voice.session.start` reads them:
 *
 * - `call-mode`: the agent's own call mode (or `config`, the installation's) runs the call
 *   realtime, both directions on its Realtime row's provider (`agent` when the agent's
 *   Realtime with named that provider);
 * - `request`: the call named a provider (the Voice Harness does);
 * - `agent`: the agent's own voice (own-voice.ts);
 * - `call`: a reconnect stays on the providers its call started on;
 * - `list`: for an agent with no voice of its own, Speech's order on the rows that serve a call (speaking), and
 *   Listening on calls (listening);
 *
 * The voice resolver (call.ts) asks these for a call's two providers; the
 * call's log line, `voice.config.get` with `route` and the `models` tool's
 * `voice` read all take the level from its answer, so they say what the call
 * did.
 */
export type VoiceDecidingLevel = "call-mode" | "request" | "agent" | "call" | "list" | "config";

/** The voice providers whose speech rows name `model` (a current row, a spelling or a superseded id). */
export function speechProvidersForModel(model: string): string[] {
  const current = curatedKindProviders("speech", model).filter((provider) => VOICE_CALL_PROVIDERS.includes(provider));
  if (current.length > 0) {
    return current;
  }
  return VOICE_CALL_PROVIDERS.filter((provider) => curatedKindSuccessor("speech", provider, model) !== undefined);
}

/**
 * The voice providers a stored voice id belongs to: those whose speech rows
 * list it as a fixed voice, else, for an id no fixed list holds, those whose
 * voices come from the account's own library (a speech row with no list).
 */
export function speechProvidersForVoice(voiceId: string): string[] {
  const listing = VOICE_CALL_PROVIDERS.filter((provider) =>
    curatedKindModels("speech", provider).some((row) => row.voices?.includes(voiceId)),
  );
  if (listing.length > 0) {
    return listing;
  }
  return VOICE_CALL_PROVIDERS.filter((provider) =>
    curatedKindModels("speech", provider).some((row) => row.voices === undefined),
  );
}

export type InferredVoiceProvider = {
  provider: string | undefined;
  /** The list chose it by itself: its account is chosen for live calls. */
  automatic: boolean;
  /**
   * The list chose a row the operator allowed: a key kept out of live calls serves it only if it cannot bill
   * (allowing a model is not the yes for an account that bills; Frank, 2026-11-16).
   */
  allowed?: true;
  /** The agent's own voice named it, or the list chose it. */
  decidedBy: "agent" | "list";
  /** The list's rows passed by on the way to it, with the level that kept each out; absent when the list was not read. */
  passedOver?: KindOrder["passedOver"];
};

/**
 * The provider a call's voice is on when the request names none. The call's
 * account is chosen for live calls as the list's when the list chose it by
 * itself (`automatic`), so a key kept out of them never serves.
 */
export function inferVoiceProvider(
  config: AgentVoiceConfig | null | undefined,
  connected: readonly string[],
  /** Whether a call can speak on a provider with no voice named (unnamed-speech-voice.ts); the list skips one that cannot. */
  canSpeak?: (provider: string) => boolean,
): InferredVoiceProvider {
  return inferVoiceProviderBy(config, connected, {
    ownVoice: hasOwnSpeakingVoice,
    order: () => callSpeakingKindOrder({ connected }),
    ...(canSpeak ? { canSpeak } : {}),
  });
}

/**
 * The same, with the list and the test for a voice of its own handed in: the upgrade that keeps every answer
 * (call-answers-upgrade.ts) asks it with what the code before phase 3 read, the Live calls list and any voice setting.
 */
export function inferVoiceProviderBy(
  config: AgentVoiceConfig | null | undefined,
  connected: readonly string[],
  read: {
    ownVoice: (config: AgentVoiceConfig | null | undefined) => boolean;
    order: () => KindOrder;
    canSpeak?: (provider: string) => boolean;
  },
): InferredVoiceProvider {
  const own = (provider: string | undefined): InferredVoiceProvider => ({
    provider,
    automatic: false,
    decidedBy: "agent",
  });
  const configured = config?.ttsProvider?.trim().toLowerCase();
  if (configured) {
    return own(configured);
  }

  // The catalogue says whose model or voice a stored one is.
  const model = config?.ttsModel?.trim() ?? "";
  const byModel = model ? speechProvidersForModel(model) : [];
  if (byModel.length === 1) {
    return own(byModel[0]);
  }
  const voiceId = config?.ttsVoiceId?.trim().toLowerCase() ?? "";
  const byVoice = voiceId ? speechProvidersForVoice(voiceId) : [];
  if (byVoice.length === 1) {
    return own(byVoice[0]);
  }

  // An agent with a voice of its own (a stored model, voice or speech-to-text choice that names no provider the catalogue
  // can tell) is never moved: it keeps the one-connected-provider answer it always had, and is otherwise unresolved.
  if (read.ownVoice(config)) {
    // A provider no call starts on by itself (xAI) is no guess either.
    const guessable = connected.filter((provider) => !liveVoiceOfferedOnly(provider));
    return own(guessable.length === 1 ? guessable[0] : undefined);
  }
  // An agent with no voice of its own calls on the first provider of the list that can serve (the order is read here,
  // before the call starts, so a call's providers are fixed when it starts).
  const order = read.order();
  logKindRouteDecision("live-voice", order);
  // A row the call cannot speak on with no voice named is passed by for the next that can (mai roll 95); with none
  // that can, the first, so the start fails with its own reason.
  const speakable = read.canSpeak ? order.candidates.find((row) => read.canSpeak?.(row.provider)) : undefined;
  const provider = speakable?.provider ?? chooseLiveVoiceProvider(order);
  return {
    provider,
    automatic: provider !== undefined,
    ...(provider !== undefined && liveVoiceRowAllowed(order, provider) ? { allowed: true as const } : {}),
    decidedBy: "list",
    passedOver: order.passedOver,
  };
}

/** One direction's provider ("" when nothing names one) and the level that chose it. */
export type CallProviderChoice = { provider: string; decidedBy: VoiceDecidingLevel };

/**
 * A call's speaking and listening providers, each by its own steps. Speaking: the request's, else the agent's own,
 * else the started call's (a reconnect), else the inferred one (its voice's, else Speech's order). Listening: the
 * same, with its own fields, else the agent's "listens with" or Listening on calls (`listening`); it no longer
 * follows speaking. A realtime call takes both to its Realtime row's provider (OpenAI unless the row is another's).
 */
export function chooseCallProviders(input: {
  /**
   * The call runs realtime, and the level that chose its row: the agent's Realtime with (`agent`), else its own call
   * mode (`call-mode`) or the installation's (`config`).
   */
  realtime?: "agent" | "call-mode" | "config";
  /** The provider of the realtime call's row (resolver/realtime.ts); absent, OpenAI. */
  realtimeProvider?: string;
  request: { sttProvider?: string; ttsProvider?: string };
  agentVoice: AgentVoiceConfig | null | undefined;
  call?: { sttProvider?: string; ttsProvider?: string };
  inferred: InferredVoiceProvider;
  /** What the call listens with when nothing above names it (call-listening.ts). */
  listening: Pick<InferredListening, "provider" | "decidedBy">;
}): { tts: CallProviderChoice; stt: CallProviderChoice } {
  if (input.realtime) {
    const both: CallProviderChoice = { provider: input.realtimeProvider ?? "openai", decidedBy: input.realtime };
    return { tts: both, stt: both };
  }
  // Nothing named a provider: the level that should have (an own voice the catalogue cannot place, or an empty list).
  const first = (
    steps: ReadonlyArray<readonly [string | undefined, VoiceDecidingLevel]>,
    fallback: VoiceDecidingLevel,
  ): CallProviderChoice => {
    const step = steps.find(([value]) => Boolean(value));
    return step
      ? { provider: (step[0] as string).toLowerCase(), decidedBy: step[1] }
      : { provider: "", decidedBy: fallback };
  };
  const tts = first(
    [
      [input.request.ttsProvider, "request"],
      [input.agentVoice?.ttsProvider, "agent"],
      [input.call?.ttsProvider, "call"],
      [input.inferred.provider, input.inferred.decidedBy],
    ],
    input.inferred.decidedBy,
  );
  const stt = first(
    [
      [input.request.sttProvider, "request"],
      [input.agentVoice?.sttProvider, "agent"],
      [input.call?.sttProvider, "call"],
      [input.listening.provider, input.listening.decidedBy],
    ],
    input.listening.decidedBy,
  );
  return { tts, stt };
}

/**
 * The transcription model a live call listens with. A live call streams, so
 * `model` is kept (as the catalogue's current id) only when it is one of the
 * provider's realtime rows. Anything else goes to the provider's live
 * transcription default (`unfit` names the model that could not stream): a
 * file-only model, a superseded id whose successor is file-only, or an id the
 * catalogue does not know would open the socket and never transcribe. No
 * model when the provider has no live default.
 */
export function liveTranscriptionModel(
  cfg: PlayerOneConfig,
  provider: string,
  model: string | undefined,
): { model: string | undefined; unfit?: string } {
  const id = model ? curatedKindDispatchId("transcription", provider, model) : undefined;
  const row = id ? curatedKindModel("transcription", provider, id) : undefined;
  if (row?.realtime) {
    return { model: row.id };
  }
  const fallback = defaultVoiceModelFor(cfg, "realtimeTranscription", provider);
  return id && fallback ? { model: fallback, unfit: id } : { model: fallback };
}
