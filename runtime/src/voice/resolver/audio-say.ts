import { accountUseRefusalOfReason } from "../../agents/providers/provider-access.js";
import { isNarrationModelAlias } from "../../canon/voice-speech-models.js";
import { curatedKindDispatchId } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SpeechAttemptFailure } from "../../tts/speech-kind.js";
import { speechDropWords } from "../../tts/speech-kind.js";
import type { AgentVoiceConfig } from "../config.js";
import type { VoiceConnectionStatus } from "../connection.js";
import { unnamedSpeechVoiceOf } from "../unnamed-speech-voice.js";
import { defaultVoiceModelFor } from "../voice-models.js";
import type { VoiceAnswer, VoiceCandidate, VoiceLevel, VoiceStep } from "./answer.js";
import { speechRowAllowed, type SpeechOrder } from "./speech.js";

/**
 * Who renders an `audio_say` clip, and with which voice and model (voice-routing
 * plan, section 03). A provider the call names, and the provider of the agent's
 * own voice, are chosen on purpose: each renders the clip or nothing does, and
 * neither is ever moved to another provider's voice. Anything else follows the
 * one Spoken replies list, passing by a row `audio_say` cannot render on (it
 * plays OpenAI's and ElevenLabs' audio only), the next row serving when one
 * cannot. audio-say-tool.ts asks this and renders what it answers.
 */

export const AUDIO_SAY_PROVIDERS = ["elevenlabs", "openai"] as const;
export type AudioSayProvider = (typeof AUDIO_SAY_PROVIDERS)[number];

function isAudioSayProvider(value: string): value is AudioSayProvider {
  return (AUDIO_SAY_PROVIDERS as readonly string[]).includes(value);
}

/**
 * A voice account refused for this turn's use ("Other people's use", or unattended use, is off for it; T-1207): the
 * account is connected, so never `provider_not_connected`. Whoever reads the answer may be the outsider, so the
 * sentence gives only the reason and names no account or key; the operator's log names them.
 */
export const AUDIO_SAY_TURN_REFUSAL_CODE = "provider_refused_for_turn";

type VoiceConnectionReason = Extract<VoiceConnectionStatus, { connected: false }>["reason"];

/** The sentence for a turn refusal, by the switch that refused it: no account, provider or key named. */
export function audioSayTurnRefusalMessage(reason: VoiceConnectionReason): string {
  return accountUseRefusalOfReason(reason) === "not_for_unattended"
    ? "Spoken replies aren't available in this run: the voice accounts are not used for unattended work."
    : "Spoken replies aren't available in this chat: the voice accounts are not used for other people's chats.";
}

/**
 * The tool's answer for a voice connection that cannot serve: a turn refusal gets its own code and the sentence that
 * names nothing; anything else is not connected, with the connection's own message for the operator's agent.
 */
export function audioSayConnectionRefusal(
  reason: VoiceConnectionReason,
  message: string,
): { code: string; message: string; forTurn: boolean } {
  return accountUseRefusalOfReason(reason)
    ? { code: AUDIO_SAY_TURN_REFUSAL_CODE, message: audioSayTurnRefusalMessage(reason), forTurn: true }
    : { code: "provider_not_connected", message, forTurn: false };
}

export type AudioSayRequest = { provider?: string; voiceId?: string; model?: string };

export type AudioSayDeps = {
  agentVoice: AgentVoiceConfig | null | undefined;
  /** The voice providers whose connection can serve now. */
  connected: readonly string[];
  status: (provider: string) => VoiceConnectionStatus;
  /** The Spoken replies list, read with the voice connection's answer for who can serve. */
  speechOrder: () => SpeechOrder;
  turnedOff: (provider: string) => boolean;
  turnedOffMessage: (provider: string) => string;
  /**
   * Why a provider the call names is refused, as speech's seam has it (speech.ts `heldRefusal`): the one-call gate's
   * answer (agents/one-call-model.ts), which the tool asks before this; undefined when the call may go.
   */
  heldRefusal?: (provider: string) => string | undefined;
};

/** A clip that cannot be made: the tool's error code, its sentence and the fields it returns beside them. */
export type AudioSayRefusal = {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  /** For the operator's log only, never the answer: the accounts a turn refusal refused, by their sentence. */
  operatorNote?: string;
};

export type AudioSayRoute =
  | { refusal: AudioSayRefusal; answer: VoiceAnswer }
  | {
      candidates: AudioSayProvider[];
      /** The list the candidates came from, when neither the call nor the agent's own voice named one. */
      list?: SpeechOrder;
      /** Rows of the list passed by before rendering, and why, for the notice. */
      failed: SpeechAttemptFailure[];
      answer: VoiceAnswer;
    };

const SUPPORTED = { supportedProviders: [...AUDIO_SAY_PROVIDERS] };

export function resolveAudioSay(
  question: { agentId: string; request: AudioSayRequest },
  deps: AudioSayDeps,
): AudioSayRoute {
  const request = question.request;
  const narration = isNarrationModelAlias(request.model?.trim() ?? "");
  const answerOf = (step?: VoiceStep, refusal?: AudioSayRefusal): VoiceAnswer => ({
    fn: narration ? "narration" : "audio-say",
    agentId: question.agentId,
    steps: step ? [step] : [],
    ...(refusal ? { refusal: { code: refusal.code, message: refusal.message } } : {}),
  });
  // A refusal that a level chose still says which: the request's provider, or the agent's own voice.
  const refuse = (refusal: AudioSayRefusal, chosen?: { provider: string; decidedBy: VoiceLevel }): AudioSayRoute => ({
    refusal,
    answer: answerOf(
      chosen
        ? {
            step: "speaking",
            provider: chosen.provider,
            decidedBy: chosen.decidedBy,
            fixed: true,
            candidates: [{ provider: chosen.provider, access: "named" }],
            passedBy: [],
          }
        : undefined,
      refusal,
    ),
  });

  const available = deps.connected.filter(isAudioSayProvider);
  // A provider the call names must be connected: never a silent switch to another.
  const explicit = request.provider?.trim().toLowerCase() ?? "";
  const explicitStatus = explicit && isAudioSayProvider(explicit) ? deps.status(explicit) : undefined;
  if (explicitStatus && !explicitStatus.connected) {
    const refusal = audioSayConnectionRefusal(explicitStatus.reason, explicitStatus.message);
    return refuse(
      refusal.forTurn
        ? { code: refusal.code, message: refusal.message, operatorNote: explicitStatus.message }
        : {
            code: refusal.code,
            message: refusal.message,
            details: { provider: explicit, reason: explicitStatus.reason },
          },
      { provider: explicit, decidedBy: "request" },
    );
  }
  if (available.length === 0) {
    // Voices connected but refused for this turn are named with the seam's own sentence, never "not connected".
    const refusedForTurn = AUDIO_SAY_PROVIDERS.flatMap((provider) => {
      const status = deps.status(provider);
      return !status.connected && accountUseRefusalOfReason(status.reason) ? [status] : [];
    });
    if (refusedForTurn.length > 0) {
      return refuse({
        code: AUDIO_SAY_TURN_REFUSAL_CODE,
        message: audioSayTurnRefusalMessage(refusedForTurn[0].reason),
        operatorNote: refusedForTurn.map((status) => status.message).join(" "),
      });
    }
    return refuse({
      code: "provider_not_connected",
      message:
        "No voice provider is connected. Ask the operator to connect ElevenLabs or OpenAI on the Accounts page (Admin → Accounts), or connect one with the providers tool, then retry.",
      details: { ...SUPPORTED, recommended: "elevenlabs" },
    });
  }
  const own = deps.agentVoice?.ttsProvider?.trim().toLowerCase() || undefined;
  if (explicit && !isAudioSayProvider(explicit)) {
    // A provider the call names is a choice on purpose: one this tool cannot render on is refused, never swapped for
    // the list's choice.
    return refuse(
      {
        code: "unsupported_provider",
        message: `audio_say renders on OpenAI or ElevenLabs only, not on ${explicit}. Name one of those, or leave the provider out to use the Spoken replies list.`,
        details: { provider: explicit, ...SUPPORTED },
      },
      { provider: explicit, decidedBy: "request" },
    );
  }
  // A provider the operator turned off for spoken replies renders nothing, named or the agent's own.
  const offFor = explicit || own;
  if (offFor && deps.turnedOff(offFor)) {
    return refuse(
      { code: "provider_turned_off", message: deps.turnedOffMessage(offFor), details: { provider: offFor } },
      { provider: offFor, decidedBy: explicit ? "request" : "agent" },
    );
  }
  const bound = (provider: AudioSayProvider, decidedBy: VoiceLevel): AudioSayRoute => ({
    candidates: [provider],
    failed: [],
    answer: answerOf({
      step: "speaking",
      provider,
      decidedBy,
      fixed: true,
      candidates: [{ provider, access: "named" }],
      passedBy: [],
    }),
  });
  if (explicit) {
    const held = deps.heldRefusal?.(explicit);
    if (held) {
      return refuse(
        { code: "needs_ok", message: held, details: { provider: explicit } },
        { provider: explicit, decidedBy: "request" },
      );
    }
    return bound(explicit as AudioSayProvider, "request");
  }
  if (own) {
    const status = isAudioSayProvider(own) ? deps.status(own) : undefined;
    if (!status || !status.connected) {
      return refuse(
        {
          code: "agent_voice_unavailable",
          message: `This agent's own voice is on ${own}, which ${
            status && !status.connected ? `cannot speak now: ${status.message}` : "audio_say cannot render."
          } The clip was not made on another provider, because a voice is never moved to another provider's. Fix the provider, or change the agent's voice with the voice tool (set_voice).`,
          details: { provider: own, ...(status && !status.connected ? { reason: status.reason } : {}) },
        },
        { provider: own, decidedBy: "agent" },
      );
    }
    // A status is read only for a provider this tool renders on, so `own` is one here.
    return bound(own as AudioSayProvider, "agent");
  }
  const list = deps.speechOrder();
  let candidates: AudioSayProvider[] = [];
  const failed: SpeechAttemptFailure[] = [];
  for (const key of list.candidates) {
    if (isAudioSayProvider(key) && available.includes(key)) {
      candidates.push(key);
    } else if (!isAudioSayProvider(key)) {
      // A row of the list that is a speech provider, but not one this tool renders on.
      failed.push({ provider: key, why: "audio_say renders on OpenAI or ElevenLabs only" });
    }
  }
  if (candidates.length === 0) {
    return refuse({
      code: "no_supported_provider",
      message:
        "No provider in the Spoken replies list (Voice Models > Speech) that audio_say renders on can serve now: OpenAI or ElevenLabs must be connected and used automatically, above the list's line.",
      details: SUPPORTED,
    });
  }
  // A voice id or a model id the call names belongs to one provider: sent to the next row it would only fail again.
  const namedVoiceOrModel = Boolean(request.voiceId?.trim()) || Boolean(request.model?.trim() && !narration);
  if (namedVoiceOrModel) {
    candidates = candidates.slice(0, 1);
  }
  const stepCandidates: VoiceCandidate[] = candidates.map((provider) => ({
    provider,
    access: speechRowAllowed(list, provider) ? "allowed" : "automatic",
  }));
  return {
    candidates,
    list,
    failed,
    answer: answerOf({
      step: "speaking",
      provider: candidates[0],
      decidedBy: "list",
      fixed: false,
      candidates: stepCandidates,
      passedBy: [
        ...list.order.passedOver.map((entry) => ({ key: entry.row.key, why: speechDropWords(entry) })),
        ...failed.map((entry) => ({ key: entry.provider, why: entry.why })),
      ],
    }),
  };
}

/** The voice and model a clip renders with on `provider`, or why it cannot. */
export type AudioSayVoiceModel =
  | {
      voiceId: string;
      /** The catalogue's current id of the model chosen. */
      model: string;
      narration: boolean;
      replyDefault?: string;
      narrationDefault?: string;
      /** The agent's own voice settings, when its provider is the one chosen. */
      stored?: AgentVoiceConfig;
    }
  | { refusal: AudioSayRefusal };

/**
 * The voice: the call's, else the agent's own when its provider is the one
 * chosen, else the provider's house voice. The model: `narration` takes the
 * agent's narration model, else the installation's narration pick or the
 * catalogue's; anything else the call's, else the agent's own, else the
 * provider's reply default. A stored value is provider-specific, so it counts
 * only when the agent's `ttsProvider` is the provider chosen.
 */
export function audioSayVoiceModel(
  provider: AudioSayProvider,
  request: AudioSayRequest,
  agentVoice: AgentVoiceConfig | null | undefined,
  cfg: PlayerOneConfig | undefined,
): AudioSayVoiceModel {
  const stored = agentVoice?.ttsProvider === provider ? agentVoice : undefined;
  const voiceId =
    request.voiceId?.trim() ||
    stored?.ttsVoiceId ||
    // The one rule for unnamed speech (unnamed-speech-voice.ts): the speech settings' voice, else the house voice.
    unnamedSpeechVoiceOf(cfg, provider);
  const requestedModel = request.model?.trim() ?? "";
  const narration = isNarrationModelAlias(requestedModel);
  const replyDefault = defaultVoiceModelFor(cfg, "speech", provider);
  const narrationDefault = defaultVoiceModelFor(cfg, "narration", provider);
  const chosen = narration
    ? stored?.narrationModel || narrationDefault
    : requestedModel || stored?.ttsModel || replyDefault;
  if (!chosen) {
    return {
      refusal: {
        code: "no_model",
        message: `The model catalogue names no ${provider} ${narration ? "narration" : "speech"} model. Pass a model id, or store one with voice(action=set_voice).`,
        details: { provider },
      },
    };
  }
  return {
    voiceId,
    model: curatedKindDispatchId("speech", provider, chosen),
    narration,
    ...(replyDefault ? { replyDefault } : {}),
    ...(narrationDefault ? { narrationDefault } : {}),
    ...(stored ? { stored } : {}),
  };
}
