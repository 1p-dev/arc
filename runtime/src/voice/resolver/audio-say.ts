import { accountUseRefusalOfReason } from "../../agents/providers/provider-access.js";
import { isNarrationModelAlias } from "../../canon/voice-speech-models.js";
import { curatedKindDispatchId } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SpeechAttemptFailure } from "../../tts/speech-kind.js";
import { speechDropWords } from "../../tts/speech-kind.js";
import type { AgentVoiceConfig } from "../config.js";
import type { VoiceConnectionStatus } from "../connection.js";
import { VOICE_NOT_IN_POOL_CODE, voiceNotInPoolMessage, voicePoolLackOf } from "../not-in-pool-refusal.js";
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
 * account is connected, so never `provider_not_connected`. Its message is the seam's own, worded for the turn
 * (`accountUseRefusalMessage`): an outsider is told the reason only, with no account, key or "turn it on".
 */
export const AUDIO_SAY_TURN_REFUSAL_CODE = "provider_refused_for_turn";

/**
 * The chat's account pool holds none of the connected voice providers' accounts (the seam's `not-in-pool`): voice is
 * connected, just not in the pool this chat pays from, so never `provider_not_connected`.
 */
export const AUDIO_SAY_NOT_IN_POOL_CODE = VOICE_NOT_IN_POOL_CODE;

/** No voice provider can serve yet and the gateway has not published readiness: the boot window, not a missing account. */
export const AUDIO_SAY_STARTING_CODE = "voice_starting";

type VoiceConnectionReason = Extract<VoiceConnectionStatus, { connected: false }>["reason"];

/**
 * The tool's code for a voice connection that cannot serve: a turn refusal keeps its own, a pool that lacks the
 * provider is `provider_not_in_pool`, anything else is not connected.
 */
export function audioSayConnectionRefusalCode(reason: VoiceConnectionReason): string {
  if (accountUseRefusalOfReason(reason)) {
    return AUDIO_SAY_TURN_REFUSAL_CODE;
  }
  return reason === "not-in-pool" ? AUDIO_SAY_NOT_IN_POOL_CODE : "provider_not_connected";
}

/**
 * The refusal for a chat whose account pool has no speech account. `poolName` is the structured field the seam sets
 * for the turn's own person only, so it names the chat's own pool and nothing else: no account, no other pool. With no
 * name (an outsider's turn, or a pool with no name) the reason only, with nothing to switch.
 */
export function audioSayNotInPoolRefusal(poolName: string | undefined): AudioSayRefusal {
  const name = poolName?.trim();
  return {
    code: AUDIO_SAY_NOT_IN_POOL_CODE,
    message: voiceNotInPoolMessage(name),
    details: { reason: "not-in-pool", ...(name ? { pool: name } : {}) },
  };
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
  /**
   * Whether the gateway is still in its boot window (`isGatewayStarting`: readiness not published yet), asked only when
   * no voice provider can serve; false after the boot, so an empty pool never reads as "still starting".
   */
  starting?: () => boolean;
};

/** A clip that cannot be made: the tool's error code, its sentence and the fields it returns beside them. */
export type AudioSayRefusal = {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  /** For the operator's log only, never the answer: the providers a turn refusal refused, and why. */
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
    const code = audioSayConnectionRefusalCode(explicitStatus.reason);
    if (code === AUDIO_SAY_NOT_IN_POOL_CODE) {
      if (explicitStatus.lacksKind) {
        return refuse(
          {
            code,
            message: explicitStatus.message,
            details: {
              provider: explicit,
              reason: explicitStatus.reason,
              ...(explicitStatus.poolName ? { pool: explicitStatus.poolName } : {}),
            },
          },
          { provider: explicit, decidedBy: "request" },
        );
      }
      return refuse(audioSayNotInPoolRefusal(explicitStatus.poolName), { provider: explicit, decidedBy: "request" });
    }
    return refuse(
      code === AUDIO_SAY_TURN_REFUSAL_CODE
        ? { code, message: explicitStatus.message, operatorNote: `${explicit}: ${explicitStatus.reason}` }
        : { code, message: explicitStatus.message, details: { provider: explicit, reason: explicitStatus.reason } },
      { provider: explicit, decidedBy: "request" },
    );
  }
  if (available.length === 0) {
    const statuses = AUDIO_SAY_PROVIDERS.map((provider) => deps.status(provider));
    // Voices connected but refused for this turn are named with the seam's own sentence, never "not connected".
    const refusedForTurn = statuses.filter(
      (status): status is Extract<VoiceConnectionStatus, { connected: false }> =>
        !status.connected && Boolean(accountUseRefusalOfReason(status.reason)),
    );
    if (refusedForTurn.length > 0) {
      return refuse({
        code: AUDIO_SAY_TURN_REFUSAL_CODE,
        message: refusedForTurn[0].message,
        operatorNote: refusedForTurn.map((status) => `${status.provider}: ${status.reason}`).join(", "),
      });
    }
    // Voice is connected, but the chat's pool holds none of it: name the chat's own pool, never "not connected".
    const notInPool = voicePoolLackOf(statuses);
    if (notInPool) {
      return refuse(audioSayNotInPoolRefusal(notInPool.poolName));
    }
    // A voice provider is in the chat's pool (resting, switched off, needs an API key, or kind off), not missing.
    const inPoolFailure = statuses.find(
      (status): status is Extract<VoiceConnectionStatus, { connected: false }> =>
        !status.connected &&
        status.reason !== "not-connected" &&
        (status.reason !== "not-in-pool" || Boolean(status.lacksKind)),
    );
    if (inPoolFailure) {
      return refuse({
        code: audioSayConnectionRefusalCode(inPoolFailure.reason),
        message: inPoolFailure.message,
        details: { provider: inPoolFailure.provider, reason: inPoolFailure.reason },
      });
    }
    // Before readiness is published the providers may not have loaded: never "not connected" in the boot window. After
    // it, nothing here says "starting".
    if (deps.starting?.() === true) {
      return refuse({
        code: AUDIO_SAY_STARTING_CODE,
        message: "Voice is still starting; try again in a moment.",
        details: { reason: "starting" },
      });
    }
    return refuse({
      code: "provider_not_connected",
      message:
        "No voice provider is connected. Ask the operator to connect ElevenLabs or OpenAI on the Accounts page (Admin → Accounts & Pools), or connect one with the providers tool, then retry.",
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
    if (status && !status.connected && status.reason === "not-in-pool") {
      // The chat's pool lacks the own voice's provider: name only the chat's own pool (the seam's `poolName`, set for
      // the turn's own person), never the seam's sentence, whose account can be another pool's.
      const pool = status.poolName?.trim();
      return refuse(
        {
          code: "agent_voice_unavailable",
          message: pool
            ? `This agent's own voice is on ${own}, and this chat's pool ${pool} has no account for it. The clip was not made on another provider, because a voice is never moved to another provider's. Switch the chat's pool, or change the agent's voice with the voice tool (set_voice).`
            : "This agent's own voice can't speak in this chat's account pool.",
          details: { provider: own, reason: status.reason, ...(pool ? { pool } : {}) },
        },
        { provider: own, decidedBy: "agent" },
      );
    }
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
        "No provider in the Spoken replies list (Admin > Voice > Services, What speaks) that audio_say renders on can serve now: OpenAI or ElevenLabs must be connected and used automatically, above the list's line.",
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
