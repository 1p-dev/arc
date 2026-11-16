import { curatedKindDispatchId, curatedKindModel } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { speechDropWords } from "../../tts/speech-kind.js";
import type { ResolvedTtsConfig, TtsDirectiveOverrides, readSpeechOrder } from "../../tts/tts.js";
import type { AgentVoiceConfig } from "../config.js";
import { offeredVoiceModel } from "../voice-models.js";

/** xAI's default voice when nothing names one ("eve is the default", docs.x.ai; extensions/xai/speech-provider.ts). */
const XAI_DEFAULT_SPEECH_VOICE = "eve";
import type { VoiceAnswer, VoiceCandidate, VoiceFunction, VoiceLevel, VoiceRefusal, VoiceStep } from "./answer.js";

/**
 * Who speaks a spoken reply, Talk's speech or the phone plugin's speech
 * (voice-routing plan, section 03), by the one Spoken replies list
 * (tts/speech-kind.ts). A provider the request names (a directive, Talk's
 * provider) speaks it or nothing does; so does the provider of the agent's own
 * voice (`ttsProvider`: a voice belongs to its provider, so another provider
 * would be another voice). Anything else takes the list's candidates in order,
 * and the next row serves when one cannot. A provider the operator turned off
 * for spoken replies speaks nothing, named, the agent's own or the list's.
 *
 * tts.ts `planSpeech` asks this and runs what it answers; the caller hands in
 * the list (`speechOrder`) so this module needs nothing of tts.ts but types.
 */

export type SpeechOrder = ReturnType<typeof readSpeechOrder>;

export type SpeakingQuestion = {
  fn: Extract<VoiceFunction, "spoken-reply" | "phone-speech">;
  agentId?: string;
  /** The provider the request names, already normalised to a speech provider id. */
  named?: string;
  /**
   * The agent named it (a directive in its own reply), not the operator: a row held for the operator's OK is refused
   * (the billing consent guard). Talk's provider and the operator's own settings are not.
   */
  namedByAgent?: boolean;
  /** Only the first row of the list may speak (`disableFallback`). */
  firstOnly?: boolean;
};

export type SpeakingDeps = {
  /** The agent's own speech provider, normalised; read only when the request names none. */
  ownProvider: () => string | undefined;
  speechOrder: () => SpeechOrder;
  turnedOff: (provider: string) => boolean;
  /** Words for a provider turned off for spoken replies. */
  turnedOffMessage: (provider: string) => string;
  /** Why a provider an agent names is refused while its row waits for the operator's OK; undefined when it is not held. */
  heldRefusal?: (provider: string) => string | undefined;
  /**
   * Why the provider a reply is bound to cannot speak on this instance (no speech for it here), or undefined when it
   * can: the answer says so, rather than naming a voice that would stay silent (mai, roll 92).
   */
  cannotSpeak?: (provider: string) => string | undefined;
};

export type SpeakingRoute =
  | { refusal: VoiceRefusal; answer: VoiceAnswer }
  | {
      /** The providers to try, first to last. */
      providers: string[];
      /** The request named the provider, or the agent speaks in its own voice: it is never moved to another. */
      bound?: { why: "named" | "agent-voice"; provider: string };
      /** The list the providers came from, when the route is not bound. */
      list?: SpeechOrder;
      answer: VoiceAnswer;
    };

/** The operator allowed this row of the Spoken replies list: it speaks by itself whatever its account's place. */
export function speechRowAllowed(list: SpeechOrder | undefined, provider: string): boolean {
  return list?.order.routable.some((state) => state.row.key === provider && state.decidedBy === "allowed") ?? false;
}

export function resolveSpeaking(question: SpeakingQuestion, deps: SpeakingDeps): SpeakingRoute {
  const answerOf = (step: VoiceStep | undefined, refusal?: VoiceRefusal): VoiceAnswer => ({
    fn: question.fn,
    ...(question.agentId ? { agentId: question.agentId } : {}),
    steps: step ? [step] : [],
    ...(refusal ? { refusal } : {}),
  });
  const fixedStep = (provider: string, decidedBy: VoiceLevel): VoiceStep => ({
    step: "speaking",
    provider,
    decidedBy,
    fixed: true,
    candidates: [{ provider, access: "named" }],
    passedBy: [],
  });
  // A refused request or own voice still says which level chose what: the agent does not follow the list either way.
  const refuse = (step: VoiceStep, refusal: VoiceRefusal): SpeakingRoute => ({
    refusal,
    answer: answerOf(step, refusal),
  });
  const boundTo = (provider: string, decidedBy: VoiceLevel, why: "named" | "agent-voice"): SpeakingRoute => {
    const step = fixedStep(provider, decidedBy);
    if (deps.turnedOff(provider)) {
      return refuse(step, { code: "provider_turned_off", message: deps.turnedOffMessage(provider), provider });
    }
    const cannot = deps.cannotSpeak?.(provider);
    if (cannot) {
      return refuse(step, { code: "provider_cannot_speak", message: cannot, provider });
    }
    return { providers: [provider], bound: { why, provider }, answer: answerOf(step) };
  };
  if (question.named) {
    if (!deps.turnedOff(question.named) && question.namedByAgent) {
      const held = deps.heldRefusal?.(question.named);
      if (held) {
        return refuse(fixedStep(question.named, "request"), {
          code: "needs_ok",
          message: held,
          provider: question.named,
        });
      }
    }
    return boundTo(question.named, "request", "named");
  }
  const own = question.agentId ? deps.ownProvider() : undefined;
  if (own) {
    return boundTo(own, "agent", "agent-voice");
  }
  const list = deps.speechOrder();
  const providers = question.firstOnly ? list.candidates.slice(0, 1) : list.candidates;
  const candidates: VoiceCandidate[] = providers.map((provider) => ({
    provider,
    access: speechRowAllowed(list, provider) ? "allowed" : "automatic",
  }));
  const step: VoiceStep = {
    step: "speaking",
    ...(providers[0] ? { provider: providers[0] } : {}),
    decidedBy: "list",
    fixed: false,
    candidates,
    passedBy: list.order.passedOver.map((entry) => ({ key: entry.row.key, why: speechDropWords(entry) })),
  };
  return { providers, list, answer: answerOf(step) };
}

/**
 * The provider an agent's own voice is on, as spoken replies read it: its stored `ttsProvider`, the one that binds its
 * replies (`resolveSpeaking`). A voice or model stored with no provider binds no reply, and so is not laid over one.
 */
export function ownVoiceProvider(agentVoice: AgentVoiceConfig | null | undefined): string | undefined {
  return agentVoice?.ttsProvider?.trim().toLowerCase() || undefined;
}

/** What a spoken reply on one provider speaks with of the agent's own and the Speech row's (`replyVoiceOn`). */
export type ReplyVoice = {
  /** The voice: the agent's own, on its own voice's provider. Absent: the speech settings' voice. */
  voice?: string;
  voiceName?: string;
  /** The model: the agent's own on that provider, else the Speech row's pick. Absent: the speech settings' model. */
  model?: string;
  speed?: number;
  instructions?: string;
};

/**
 * What a spoken reply on `provider` speaks with (voice-routing plan; Frank, 2026-11-16, "an agent's voice is its own
 * identity"): on the provider of the agent's own voice, its voice, speed and style, and its own speech model when that
 * provider offers it; on any provider, else the Speech row's model pick (`agents.defaults.voiceModels.speech`); else
 * the speech settings (`messages.tts`), which is what an empty answer leaves. A directive in the reply still wins over
 * all of it, and `withReplyVoice` lays over only a voice and model that fit together.
 */
export function replyVoiceOn(
  provider: string,
  agentVoice: AgentVoiceConfig | null | undefined,
  cfg: PlayerOneConfig | undefined,
): ReplyVoice {
  const own = ownVoiceProvider(agentVoice) === provider ? agentVoice : undefined;
  const ownModel = own?.ttsModel?.trim() ? offeredVoiceModel("speech", provider, own.ttsModel.trim()) : undefined;
  const picked = cfg?.agents?.defaults?.voiceModels?.speech?.[provider]?.trim();
  const model = ownModel ?? (picked ? offeredVoiceModel("speech", provider, picked) : undefined);
  const voice = own?.ttsVoiceId?.trim();
  return {
    ...(voice ? { voice } : {}),
    ...(voice && own?.ttsVoiceName?.trim() ? { voiceName: own.ttsVoiceName.trim() } : {}),
    ...(model ? { model } : {}),
    ...(typeof own?.ttsSpeed === "number" ? { speed: own.ttsSpeed } : {}),
    ...(own?.ttsInstructions?.trim() ? { instructions: own.ttsInstructions.trim() } : {}),
  };
}

/**
 * The speech settings with a reply's own voice on `provider` laid over them, as the speech provider reads them. On
 * OpenAI, whose models each take a fixed set of voices, the voice and the model the render will send (the reply's
 * directive, else this, else the settings) must be one of the model's row's: the reply's voice and model are laid
 * over together where they fit, else the one that fits, else neither, so a reply never fails where the settings spoke.
 */
export function withReplyVoice(
  config: ResolvedTtsConfig,
  provider: string,
  reply: ReplyVoice,
  overrides?: TtsDirectiveOverrides,
): ResolvedTtsConfig {
  switch (provider) {
    case "elevenlabs":
      return {
        ...config,
        elevenlabs: {
          ...config.elevenlabs,
          ...(reply.voice ? { voiceId: reply.voice } : {}),
          ...(reply.model ? { modelId: reply.model } : {}),
          voiceSettings: {
            ...config.elevenlabs.voiceSettings,
            ...(reply.speed !== undefined ? { speed: reply.speed } : {}),
          },
        },
      };
    case "openai": {
      const fits = (voice: string | undefined, model: string | undefined) => {
        const sentModel = overrides?.openai?.model ?? model ?? config.openai.model;
        const sentVoice = overrides?.openai?.voice ?? voice ?? config.openai.voice;
        const listed = curatedKindModel(
          "speech",
          provider,
          curatedKindDispatchId("speech", provider, sentModel),
        )?.voices;
        return !listed || listed.includes(sentVoice);
      };
      const [voice, model] = (
        [
          [reply.voice, reply.model],
          [reply.voice, undefined],
          [undefined, reply.model],
        ] as const
      ).find(([v, m]) => (v || m) && fits(v, m)) ?? [undefined, undefined];
      return {
        ...config,
        openai: {
          ...config.openai,
          ...(voice ? { voice } : {}),
          ...(model ? { model } : {}),
          ...(reply.speed !== undefined ? { speed: reply.speed } : {}),
          ...(reply.instructions ? { instructions: reply.instructions } : {}),
        },
      };
    }
    case "xai":
      // xAI's speech takes a voice and a language, no model or speed (extensions/xai/speech-provider.ts).
      return reply.voice ? { ...config, xai: { ...config.xai, voiceId: reply.voice } } : config;
    default:
      return config;
  }
}

/**
 * The model and voice a spoken reply speaks with on `provider`, as its speech
 * provider reads them: the request's directive, else `config`, which the reply
 * path has laid the agent's own voice over (`withReplyVoice`). This is
 * reported, not chosen: the speech provider reads the same settings.
 */
export function spokenReplySettings(
  provider: string,
  config: ResolvedTtsConfig,
  overrides?: TtsDirectiveOverrides,
): { model?: string; voice?: string } {
  const compact = (model: string | undefined, voice: string | undefined) => ({
    ...(model ? { model } : {}),
    ...(voice ? { voice } : {}),
  });
  switch (provider) {
    case "elevenlabs":
      return compact(
        overrides?.elevenlabs?.modelId ?? config.elevenlabs.modelId,
        overrides?.elevenlabs?.voiceId ?? config.elevenlabs.voiceId,
      );
    case "openai":
      return compact(overrides?.openai?.model ?? config.openai.model, overrides?.openai?.voice ?? config.openai.voice);
    case "microsoft":
      return compact(undefined, overrides?.microsoft?.voice ?? config.edge.voice);
    case "xai":
      return compact(undefined, config.xai?.voiceId ?? XAI_DEFAULT_SPEECH_VOICE);
    default:
      return {};
  }
}
