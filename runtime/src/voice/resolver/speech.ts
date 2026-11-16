import { speechDropWords } from "../../tts/speech-kind.js";
import type { ResolvedTtsConfig, TtsDirectiveOverrides, readSpeechOrder } from "../../tts/tts.js";
import type { AgentVoiceConfig } from "../config.js";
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
 * The model and voice a spoken reply speaks with on `provider`, as its speech
 * provider reads them: the request's directive, else the speech settings
 * (`messages.tts`), else the catalogue's default. This is reported, not
 * chosen: the speech provider reads the same settings. An agent's own voice id
 * and models, and the Speech row's Voice model pick, are not read by spoken
 * replies today (the voice-routing audit, 2026-11-16).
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
    default:
      return {};
  }
}

/** The agent's own speech provider, as spoken replies read it: its stored `ttsProvider` alone. */
export function ownSpeechProvider(
  agentVoice: AgentVoiceConfig | null | undefined,
  normalize: (provider: string | undefined) => string | undefined,
): string | undefined {
  return normalize(agentVoice?.ttsProvider);
}
