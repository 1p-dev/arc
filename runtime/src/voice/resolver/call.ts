import { connectionProviderName } from "../../agents/providers/provider-access-message.js";
import type { ProviderAccessUse } from "../../agents/providers/provider-access.js";
import { LISTED_KIND_PAGES, turnedOffRefusal } from "../../agents/routing/kind-resolver.js";
import type { SpeechSocket } from "../../catalog/catalogue-format.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { AgentVoiceConfig } from "../config.js";
import { liveCallUse } from "../connection.js";
import { liveVoiceTurnedOff } from "../live-voice-kind.js";
import { hasOwnSpeakingVoice } from "../own-voice.js";
import { unnamedSpeechVoice, speaksWithoutANamedVoice } from "../unnamed-speech-voice.js";
import { defaultVoiceModelFor, liveCallSpeechModel } from "../voice-models.js";
import { accessFor, type VoiceAnswer, type VoicePassedBy, type VoiceRefusal, type VoiceStep } from "./answer.js";
import { inferListeningProvider, type InferredListening } from "./call-listening.js";
import {
  chooseCallProviders,
  inferVoiceProvider,
  liveTranscriptionModel,
  type CallProviderChoice,
} from "./call-providers.js";
import { passedByOf } from "./passed-by.js";
import { realtimeCallChoice } from "./realtime.js";

/**
 * A live call's choices (voice-routing plan, section 03): its mode, its two
 * providers, the models and the voice each direction takes, and the account
 * use each is resolved with. Asked once by `voice.session.start` before the
 * call is registered, and by `explainAgentVoice` for a call started from a
 * chat; nothing switches during a call, and a reconnect stays on the call's
 * choices (`call`).
 *
 * The precedence, for each direction: the call mode (realtime takes both to
 * its Realtime row: the agent's Realtime with, else the list's), the request, the agent's own setting, the call
 * already running, then the list: Speech's order on the rows that serve a
 * call for speaking, Listening on calls for listening. The model: the
 * request's, else the agent's own on the same provider, else the list's row,
 * else the installation's pick, else the catalogue's, and only one the voice
 * service can stream. The voice: the request's, else the agent's own on the provider
 * chosen, else the provider's house voice.
 */

/** What the call itself names: the Voice Harness's profile; a call from a chat names nothing. */
export type CallRequest = {
  sttProvider?: string;
  ttsProvider?: string;
  sttModel?: string;
  ttsModel?: string;
  ttsVoiceId?: string;
  /** An account the request names for a direction, which makes that direction's account a choice on purpose. */
  sttCredentialId?: string;
  ttsCredentialId?: string;
};

export type CallRouteQuestion = {
  agentId: string;
  request: CallRequest;
  /** The call already running under the same chat: a reconnect. */
  call?: { sttProvider?: string; ttsProvider?: string; sttCredentialId?: string; ttsCredentialId?: string };
  /**
   * The realtime session realtime-mode.ts built from `realtimeCallChoice`, when the call runs realtime, and the level
   * that chose its row: the agent's own Realtime with (`agent`), else its own call mode (`call-mode`, the default) or
   * the installation's (`config`). `passedBy`: the provider its Realtime with names, which could not serve.
   */
  realtime?: {
    provider?: string;
    model: string;
    voice: string;
    decidedBy?: "agent" | "call-mode" | "config";
    passedBy?: VoicePassedBy;
  };
  agentVoice: AgentVoiceConfig | null | undefined;
  /** The voice providers whose connection can serve voice now. */
  connected: readonly string[];
};

export type CallRouteDeps = {
  cfg: PlayerOneConfig;
  /** What the connected voice service announced it can run. */
  supports: (capability: string) => boolean;
};

export type CallRoute = {
  answer: VoiceAnswer;
  chosen: { tts: CallProviderChoice; stt: CallProviderChoice };
  /** The agent's stored provider for the direction is the one chosen, so its other stored settings apply. */
  matchesStored: { stt: boolean; tts: boolean };
  /** The listening model; `unfit` names a model that cannot stream, which it replaced. */
  listen?: { model: string | undefined; unfit?: string };
  /** The speaking model and the socket it streams on; `unfit` names a model no socket the voice service speaks serves. */
  speech?: { model?: string; unfit?: string; socket?: SpeechSocket };
  ttsVoiceId?: string;
  /** The speech-to-speech model a realtime call runs on, and the one an all-one-provider call could. */
  realtimeModel?: string;
  /** The account use each direction is resolved with, and the account the request or the call names. */
  sttUse: ProviderAccessUse;
  ttsUse: ProviderAccessUse;
  sttCredentialId?: string;
  ttsCredentialId?: string;
  /** Present when the call cannot start: the start fails with its message. */
  refusal?: VoiceRefusal;
};

const INCOMPLETE = "Voice provider setup is incomplete. Choose OpenAI or ElevenLabs for this agent, then try again.";

export function resolveCallRoute(question: CallRouteQuestion, deps: CallRouteDeps): CallRoute {
  const { request, agentVoice, call, realtime } = question;
  const inferred = inferVoiceProvider(agentVoice, question.connected, (provider) =>
    speaksWithoutANamedVoice(deps.cfg, provider),
  );
  // Listening on calls is read only when nothing ahead of it names the listening: a realtime call, a request or a
  // reconnect does.
  const listensWith: InferredListening =
    realtime || request.sttProvider || call?.sttProvider
      ? { provider: undefined, automatic: false, decidedBy: "list" }
      : inferListeningProvider(agentVoice, question.connected, deps.cfg);
  // A reconnect stays on the providers its call started on: the lists are read for a new call only.
  const chosen = chooseCallProviders({
    ...(realtime ? { realtime: realtime.decidedBy ?? "call-mode", realtimeProvider: realtime.provider } : {}),
    request: { sttProvider: request.sttProvider, ttsProvider: request.ttsProvider },
    agentVoice,
    call,
    inferred,
    listening: listensWith,
  });
  const tts = chosen.tts.provider;
  const stt = chosen.stt.provider;
  const stored = (value: string | undefined) => (value || "").toLowerCase();
  const matchesStored = {
    stt: !stored(agentVoice?.sttProvider) || stored(agentVoice?.sttProvider) === stt,
    tts: !stored(agentVoice?.ttsProvider) || stored(agentVoice?.ttsProvider) === tts,
  };

  // A reconnect stays on the account its call started on (as the tunnel's control.start does), unless the request
  // names one.
  const sttCredentialId = request.sttCredentialId ?? (call?.sttProvider === stt ? call?.sttCredentialId : undefined);
  const ttsCredentialId = request.ttsCredentialId ?? (call?.ttsProvider === tts ? call?.ttsCredentialId : undefined);
  // Each direction's account is chosen for live calls. A provider the list chose by itself (no request, stored
  // voice, fast voice, started call or named account named it) never runs on a key kept out of them; one named on
  // purpose may: the agent's stored voice and its Fast voice switch are the operator's own choice (Frank, 2026-11-16).
  const ttsAutomatic = !realtime && chosen.tts.decidedBy === "list" && inferred.automatic && !ttsCredentialId;
  const sttAutomatic = !realtime && chosen.stt.decidedBy === "list" && listensWith.automatic && !sttCredentialId;
  const ttsAllowed = inferred.allowed === true;
  const sttAllowed = listensWith.allowed === true;
  const base = {
    chosen,
    matchesStored,
    sttUse: liveCallUse(sttAutomatic, sttAllowed),
    ttsUse: liveCallUse(ttsAutomatic, ttsAllowed),
    // A fast-voice call runs on the OpenAI connection's own choice of account, whatever the request named.
    ...(!realtime && sttCredentialId ? { sttCredentialId } : {}),
    ...(!realtime && ttsCredentialId ? { ttsCredentialId } : {}),
  };
  const passedBy = {
    speaking: chosen.tts.decidedBy === "list" ? passedByOf(inferred.passedOver ?? [], "live calls") : [],
    listening: chosen.stt.decidedBy === "list" ? passedByOf(listensWith.passedOver ?? [], "live calls") : [],
  };
  const answerOf = (steps: VoiceStep[], refusal?: VoiceRefusal): VoiceAnswer => ({
    fn: "call",
    agentId: question.agentId,
    mode: realtime ? "realtime" : "chained",
    steps,
    ...(refusal ? { refusal } : {}),
  });
  const accessOf = (automatic: boolean, allowed: boolean) => (automatic ? accessFor("list", allowed) : "named");
  // The two directions as chosen, before their models: what a refused start still says it chose.
  const bare = (
    step: "listening" | "speaking",
    choice: CallProviderChoice,
    automatic: boolean,
    allowed: boolean,
  ): VoiceStep => ({
    step,
    ...(choice.provider ? { provider: choice.provider } : {}),
    decidedBy: choice.decidedBy,
    fixed: true,
    candidates: choice.provider ? [{ provider: choice.provider, access: accessOf(automatic, allowed) }] : [],
    passedBy: passedBy[step],
  });
  const refuse = (refusal: VoiceRefusal): CallRoute => ({
    ...base,
    answer: answerOf(
      [bare("listening", chosen.stt, sttAutomatic, sttAllowed), bare("speaking", chosen.tts, ttsAutomatic, ttsAllowed)],
      refusal,
    ),
    refusal,
  });

  if (!stt || !tts) {
    return refuse({ code: "voice_provider_incomplete", message: INCOMPLETE });
  }
  // A provider the operator turned off for live calls starts no new call: the request's, the agent's own voice or
  // fast voice's alike. A reconnect stays on the providers its call started on.
  const turnedOff = call ? undefined : [tts, stt].find((provider) => liveVoiceTurnedOff(provider));
  if (turnedOff) {
    return refuse({
      code: "voice_provider_turned_off",
      message: `${connectionProviderName(turnedOff)} is turned off for live calls. It can be turned back on under "Turned off" in Admin → ${LISTED_KIND_PAGES["live-voice"]}.`,
      agentMessage: turnedOffRefusal("live-voice", turnedOff),
      provider: turnedOff,
    });
  }

  // The models: the request's, else the agent's stored one on the same provider, else the list's row, else the
  // installation's pick or the catalogue's default, each as the catalogue's current id, and the transcription model
  // only if it streams. A realtime call takes OpenAI's defaults: the request's and the agent's models may name the
  // agent's usual provider.
  const sttDefault = defaultVoiceModelFor(deps.cfg, "realtimeTranscription", stt);
  const listRow = chosen.stt.decidedBy === "list" && listensWith.provider === stt ? listensWith.model : undefined;
  const listen = liveTranscriptionModel(
    deps.cfg,
    stt,
    realtime
      ? sttDefault
      : request.sttModel ||
          (matchesStored.stt ? agentVoice?.sttModel : undefined) ||
          listRow ||
          sttDefault ||
          undefined,
  );
  // A live call streams its replies, so it speaks with a row one of the provider's live-call sockets serves, of
  // those the connected voice service announced it speaks.
  const speech = liveCallSpeechModel(
    deps.cfg,
    tts,
    realtime ? undefined : request.ttsModel || (matchesStored.tts ? agentVoice?.ttsModel : undefined) || undefined,
    deps.supports,
  );
  // The speech-to-speech model: the one a fast-voice call runs on, and on any other call whose two directions are one
  // provider's, the one it could. Only the agent's switch runs a call on it (#821).
  const realtimeModel = realtime
    ? realtime.model
    : stt === tts
      ? defaultVoiceModelFor(deps.cfg, "realtimeVoice", stt)
      : undefined;
  // A fast-voice call's own cues speak in the Realtime voice, so the call sounds like one voice throughout. With no voice
  // named, the speech settings' voice for the provider, else its house voice (unnamed-speech-voice.ts): a list row always
  // comes with a voice it can speak, and the answer says which.
  const ttsVoiceId = realtime
    ? realtime.voice
    : request.ttsVoiceId ||
      (matchesStored.tts ? agentVoice?.ttsVoiceId : undefined) ||
      unnamedSpeechVoice(deps.cfg, tts) ||
      undefined;

  const listening: VoiceStep = {
    ...bare("listening", chosen.stt, sttAutomatic, sttAllowed),
    ...(listen.model ? { model: listen.model } : {}),
    candidates: [
      { provider: stt, ...(listen.model ? { model: listen.model } : {}), access: accessOf(sttAutomatic, sttAllowed) },
    ],
    ...(listen.unfit ? { replaced: { model: listen.unfit, by: listen.model, why: "it cannot stream" } } : {}),
  };
  const speaking: VoiceStep = {
    ...bare("speaking", chosen.tts, ttsAutomatic, ttsAllowed),
    ...(speech.model ? { model: speech.model } : {}),
    ...(ttsVoiceId ? { voice: ttsVoiceId } : {}),
    candidates: [
      { provider: tts, ...(speech.model ? { model: speech.model } : {}), access: accessOf(ttsAutomatic, ttsAllowed) },
    ],
    ...(speech.unfit
      ? { replaced: { model: speech.unfit, by: speech.model, why: "no socket the voice service speaks serves it" } }
      : {}),
  };
  const steps: VoiceStep[] = realtime
    ? [
        {
          step: "conversing",
          provider: stt,
          model: realtime.model,
          voice: realtime.voice,
          decidedBy: realtime.decidedBy ?? "call-mode",
          fixed: true,
          candidates: [{ provider: stt, model: realtime.model, access: "named" }],
          passedBy: realtime.passedBy ? [realtime.passedBy] : [],
        },
        listening,
        speaking,
      ]
    : [listening, speaking];

  const route: CallRoute = {
    ...base,
    answer: answerOf(steps),
    listen,
    speech,
    ...(ttsVoiceId ? { ttsVoiceId } : {}),
    ...(realtimeModel ? { realtimeModel } : {}),
  };
  if (!listen.model) {
    const refusal = {
      code: "voice_no_listening_model",
      message: `Arc has no ${connectionProviderName(stt)} model that can listen on a live call. Ask the agent to choose another voice provider.`,
      agentMessage: `The model catalogue has no ${stt} live transcription model. Choose another speech-to-text provider for this agent with the voice tool (set_voice), then try again.`,
      provider: stt,
    };
    return { ...route, answer: answerOf(steps, refusal), refusal };
  }
  // A realtime call speaks with its realtime model, and the voice service reads no speech model for its cues.
  if (!speech.model && !realtime) {
    const refusal = {
      code: "voice_no_speaking_model",
      message: `Arc has no ${connectionProviderName(tts)} model that can speak on a live call. Ask the agent to choose another voice provider.`,
      agentMessage: speech.unfit
        ? `No ${tts} speech model in the model catalogue can speak on a live call. Choose another speech provider for this agent with the voice tool (set_voice), then try again.`
        : `The model catalogue has no ${tts} speech model. Set one for this agent with the voice tool (set_voice), then try again.`,
      provider: tts,
    };
    return { ...route, answer: answerOf(steps, refusal), refusal };
  }
  return route;
}

/**
 * A new call started from a chat, which names nothing: the call mode, the agent's own settings, then the lists. `explain` and the `voice` tool's call test ask it; the call itself asks `resolveCallRoute` with the
 * realtime session realtime-mode.ts built.
 */
export function resolveNewChatCall(
  question: Pick<CallRouteQuestion, "agentId" | "agentVoice" | "connected">,
  deps: CallRouteDeps,
): CallRoute {
  const realtime = realtimeCallChoice(deps.cfg, question.agentVoice, question.connected, undefined, deps.supports);
  return resolveCallRoute(
    {
      ...question,
      request: {},
      ...(realtime
        ? {
            realtime: {
              provider: realtime.provider,
              model: realtime.model,
              voice: realtime.voice,
              decidedBy: realtime.decidedBy,
              ...(realtime.passedBy ? { passedBy: realtime.passedBy } : {}),
            },
          }
        : {}),
    },
    deps,
  );
}

/**
 * The provider a chained call from a chat speaks on for this agent, with nothing named and realtime aside: its own
 * voice's, else Speech's order on the rows that serve a call. The Voice pages' plan check asks it.
 */
export function chainedCallProvider(
  agentVoice: AgentVoiceConfig | null | undefined,
  connected: readonly string[],
): string | undefined {
  return inferVoiceProvider(agentVoice, connected).provider;
}

/**
 * The speech provider an agent's own voice is on when it stores none: the one its model or voice belongs to, or the
 * one voice provider connected. Undefined for a voice that names its provider, and for an agent with no voice of its
 * own. What a voice moved to another provider leaves behind is read against it (own-voice.ts `staleOnProviderChange`).
 */
export function inferredOwnSpeechProvider(
  agentVoice: AgentVoiceConfig | null | undefined,
  connected: () => readonly string[],
): string | undefined {
  if (!agentVoice || agentVoice.ttsProvider?.trim() || !hasOwnSpeakingVoice(agentVoice)) {
    return undefined;
  }
  return inferVoiceProvider(agentVoice, connected()).provider;
}
