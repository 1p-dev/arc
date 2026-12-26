import { withAuthProfileStoreReadScope } from "../../agents/auth-profiles/store.js";
import { turnedOffRefusal } from "../../agents/routing/kind-resolver.js";
import { isTurnedOffForKind } from "../../agents/routing/kind-sources.js";
import { effectiveTurnUseContext, type TurnContextInput } from "../../agents/turn-use-scope.js";
import { FAST_VOICE_PROVIDER } from "../../canon/voice-speech-models.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import {
  productionRecordingTranscriberDeps,
  type RecordingTranscriberDeps,
} from "../../media-understanding/recording-transcriber.js";
import { normalizeSpeechProviderId } from "../../tts/provider-registry.js";
import { speechRowKey, type SpeechKindDeps } from "../../tts/speech-kind.js";
import { cannotSpeakWords, readSpeechOrder, resolveTtsConfig } from "../../tts/tts.js";
import { type AgentVoiceConfig, getAgentVoiceConfig } from "../config.js";
import { connectedVoiceProviders, voiceConnectionStatus, type VoiceConnectionStatus } from "../connection.js";
import { hasOwnSpeakingVoice } from "../own-voice.js";
import { voiceBotSupports } from "../tunnel-slot.js";
import { stepOf, type VoiceAnswer, type VoiceFunction, type VoiceLevel } from "./answer.js";
import { audioSayVoiceModel, resolveAudioSay } from "./audio-say.js";
import { resolveNewChatCall } from "./call.js";
import { passedByForReader } from "./passed-by.js";
import { replyVoiceOn, resolveSpeaking, spokenReplySettings, type SpeechOrder, withReplyVoice } from "./speech.js";
import { resolveTranscribing } from "./transcription.js";

/**
 * What an agent will use for every voice function, and which level decided
 * each (voice-routing plan, section 03): the resolver asked once per function
 * with nothing named, as a new call from a chat, a spoken reply, an `audio_say`
 * clip, narration, the phone plugin's speech and a voice note would ask it.
 * `voice.config.get` with `route` returns it, for the Voice Models tabs, the
 * agent's voice page and the `models` tool's `voice` read. It starts nothing,
 * changes nothing and logs no answer of its own.
 *
 * `call` and `speech` are the shapes the pages read since 4.0.34, taken from
 * the answers; `answers` holds every function's full answer.
 */
export type AgentVoiceExplanation = {
  agentId: string;
  ownVoice: boolean;
  answers: Record<VoiceFunction, VoiceAnswer>;
  call: {
    /** The level that chose the provider the call speaks on. */
    decidedBy: VoiceLevel;
    listensWith: { provider?: string; model?: string; decidedBy: VoiceLevel };
    /** `voice` absent: the provider's default voice. */
    speaksWith: { provider?: string; model?: string; voice?: string; decidedBy: VoiceLevel };
    /**
     * The realtime model a call runs on (OpenAI's, or xAI's on a voice-bot that runs it) and its voice, while the call
     * runs realtime. `decidedBy` above is `agent` when the agent's Realtime with chose it.
     */
    realtime?: { provider: string; model?: string; voice: string };
  };
  /** Spoken replies: the provider, and the voice it speaks them with. */
  speech: { decidedBy: VoiceLevel; provider?: string; voice?: string };
};

export type ExplainDeps = {
  cfg?: PlayerOneConfig;
  /** The agent's stored voice; absent, read from its workspace. */
  agentVoice?: AgentVoiceConfig | null;
  /** The voice providers whose connection can serve voice now; absent, the connections' own answer. */
  connected?: readonly string[];
  /** Each voice provider's connection status; absent, the connections' own answer. */
  status?: (provider: string) => VoiceConnectionStatus;
  /** The Spoken replies list; absent, read as a reply reads it (`audio_say` hands in the voice connection's answer). */
  speechOrder?: (blockOf?: SpeechKindDeps["blockOf"]) => SpeechOrder;
  supports?: (capability: string) => boolean;
  /** The Transcription list's readers; absent, the production ones. */
  transcriberDeps?: RecordingTranscriberDeps;
  /** Why a reply bound to a provider cannot speak on this instance (tts.ts `cannotSpeakWords`). */
  cannotSpeak?: (provider: string) => string | undefined;
  /**
   * The turn the answer is read for (T-1207): a page passes its connection's, a tool in a run reads its run's. An
   * account the turn may not use is not connected for it.
   */
  turnContext?: TurnContextInput;
};

export function explainAgentVoice(agentId: string, deps: ExplainDeps = {}): AgentVoiceExplanation {
  // Every list below judges its rows against the accounts store: one load serves them all.
  return withAuthProfileStoreReadScope(() => explainInScope(agentId, deps));
}

function explainInScope(agentId: string, deps: ExplainDeps): AgentVoiceExplanation {
  const cfg = deps.cfg ?? loadConfig();
  const agentVoice = deps.agentVoice !== undefined ? deps.agentVoice : getAgentVoiceConfig(agentId);
  const turn = deps.turnContext ? { turnContext: deps.turnContext } : {};
  const connected = deps.connected ?? connectedVoiceProviders(turn);
  const status = deps.status ?? ((provider: string) => voiceConnectionStatus(provider, turn));
  const speechOrder = deps.speechOrder ?? ((blockOf) => readSpeechOrder(cfg, blockOf ? { blockOf, ...turn } : turn));
  const turnedOff = (provider: string) => isTurnedOffForKind("spoken-replies", provider);
  const turnedOffMessage = (provider: string) => turnedOffRefusal("spoken-replies", provider);
  const ownProvider = () => normalizeSpeechProviderId(agentVoice?.ttsProvider);

  // A call started from a chat names nothing: the call mode, the agent's own settings, then the lists.
  const call = resolveNewChatCall(
    { agentId, agentVoice, connected },
    { cfg, supports: deps.supports ?? voiceBotSupports },
  ).answer;

  const spoken = resolveSpeaking(
    { fn: "spoken-reply", agentId },
    {
      ownProvider,
      speechOrder: () => speechOrder(),
      turnedOff,
      turnedOffMessage,
      cannotSpeak: deps.cannotSpeak ?? ((provider) => cannotSpeakWords(provider, cfg)),
    },
  ).answer;
  const ttsConfig = resolveTtsConfig(cfg);
  const spokenStep = stepOf(spoken, "speaking");
  if (spokenStep?.provider) {
    const provider = spokenStep.provider;
    Object.assign(
      spokenStep,
      spokenReplySettings(provider, withReplyVoice(ttsConfig, provider, replyVoiceOn(provider, agentVoice, cfg))),
    );
  }

  const phoneRoute = resolveSpeaking(
    { fn: "phone-speech" },
    { ownProvider, speechOrder: () => speechOrder(), turnedOff, turnedOffMessage },
  );
  const phone = phoneRoute.answer;
  const phoneStep = stepOf(phone, "speaking");
  if (phoneStep && "list" in phoneRoute && phoneRoute.list) {
    // The phone plugin passes by a provider that cannot speak in a telephone format when it tries it.
    const telephony = new Set(
      phoneRoute.list.providers.filter((provider) => provider.synthesizeTelephony).map(speechRowKey),
    );
    phoneStep.passedBy.push(
      ...phoneStep.candidates
        .filter((candidate) => !telephony.has(candidate.provider))
        .map((candidate) => ({ key: candidate.provider, why: "it cannot speak in a telephone format" })),
    );
    phoneStep.candidates = phoneStep.candidates.filter((candidate) => telephony.has(candidate.provider));
    if (phoneStep.candidates[0]) {
      phoneStep.provider = phoneStep.candidates[0].provider;
    } else {
      delete phoneStep.provider;
    }
  }

  const clip = (model?: string) => {
    const blockOf: SpeechKindDeps["blockOf"] = (provider) => {
      if (!provider.connection) {
        return undefined;
      }
      const state = status(provider.connection);
      return state.connected ? undefined : state.reason;
    };
    const route = resolveAudioSay(
      { agentId, request: model ? { model } : {} },
      { agentVoice, connected, status, speechOrder: () => speechOrder(blockOf), turnedOff, turnedOffMessage },
    );
    const step = stepOf(route.answer, "speaking");
    if (!("refusal" in route) && step?.provider) {
      const picked = audioSayVoiceModel(route.candidates[0], model ? { model } : {}, agentVoice, cfg);
      if (!("refusal" in picked)) {
        step.model = picked.model;
        step.voice = picked.voiceId;
      }
    }
    return route.answer;
  };

  // Voice notes, recordings and attachments: the Transcription list, judged for the same turn as the other voice reads.
  const transcription = resolveTranscribing(
    cfg,
    { agentId },
    { ...(deps.transcriberDeps ?? productionRecordingTranscriberDeps), ...turn },
  ).answer;

  const listening = stepOf(call, "listening");
  const speaking = stepOf(call, "speaking");
  const conversing = stepOf(call, "conversing");
  const audioSay = clip();
  const narration = clip("narration");
  // Whoever reads the explanation (T-1207 Done Gate): a page passes its connection's turn, the voice tool reads its
  // run's. An outsider is told why a row was passed by without the account window or "turn it on".
  passedByForReader([spoken, audioSay, narration, phone, transcription, call], {
    outside: effectiveTurnUseContext(deps.turnContext).outside,
  });
  const realtime: AgentVoiceExplanation["call"]["realtime"] = conversing?.voice
    ? {
        provider: conversing.candidates?.[0]?.provider || FAST_VOICE_PROVIDER,
        ...optional("model", conversing.model),
        voice: conversing.voice,
      }
    : undefined;
  return {
    agentId,
    ownVoice: hasOwnSpeakingVoice(agentVoice),
    answers: {
      "spoken-reply": spoken,
      "audio-say": audioSay,
      narration,
      "phone-speech": phone,
      transcription,
      call,
    },
    // A realtime call hears, thinks and speaks on its one speech-to-speech model (dev host roll 99): both directions
    // name it, decided by the level that chose its row (its Realtime with, else the call mode), as the Calls tab does.
    call: conversing
      ? {
          decidedBy: conversing.decidedBy,
          listensWith: {
            ...optional("provider", conversing.provider),
            ...optional("model", conversing.model),
            decidedBy: conversing.decidedBy,
          },
          speaksWith: {
            ...optional("provider", conversing.provider),
            ...optional("model", conversing.model),
            ...optional("voice", conversing.voice),
            decidedBy: conversing.decidedBy,
          },
          ...(realtime ? { realtime } : {}),
        }
      : {
          decidedBy: speaking?.decidedBy ?? "list",
          listensWith: {
            ...optional("provider", listening?.provider),
            ...optional("model", listening?.model),
            decidedBy: listening?.decidedBy ?? "list",
          },
          speaksWith: {
            ...optional("provider", speaking?.provider),
            ...optional("model", speaking?.model),
            ...optional("voice", speaking?.voice),
            decidedBy: speaking?.decidedBy ?? "list",
          },
        },
    speech: {
      decidedBy: spokenStep?.decidedBy ?? "list",
      ...optional("provider", spokenStep?.provider),
      ...optional("voice", spokenStep?.voice),
    },
  };
}

function optional<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  return value ? ({ [key]: value } as Record<K, string>) : {};
}
