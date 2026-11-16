import { logKindRouteDecision } from "../../agents/routing/decision-log.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  productionRecordingTranscriberDeps,
  recordingTranscribersOf,
  transcriptionKindOrder,
  type RecordingTranscriber,
  type RecordingTranscriberDeps,
} from "../../media-understanding/recording-transcriber.js";
import { RECORDING_TRANSCRIBER_REFUSAL } from "../../media-understanding/recording-transcription-messages.js";
import type { VoiceAnswer, VoiceStep } from "./answer.js";
import { logVoiceRoute } from "./log.js";
import { passedByOf } from "./passed-by.js";

/**
 * Who transcribes a voice note, a chat recording or an audio attachment
 * (voice-routing plan, section 03): the Transcription list
 * (media-understanding/recording-transcriber.ts, the list's one builder), the
 * next row trying when one fails on its account. The agent's voice plays no
 * part. The media runner's audio path (Discord voice, the mention check on a
 * group's voice note, plugins' transcription) runs the transcribers the config
 * names, or one installed on this machine, before the list, as it always did,
 * and says so with `configured` and `local`. Every transcription path asks
 * this, and `transcriptionChain` logs the answer once.
 */

export type TranscribingQuestion = {
  agentId?: string;
  /** The first transcriber the config names, which the media runner runs before the list: its provider or command. */
  configured?: string;
  /** A transcriber found on this machine, which the media runner runs alone. */
  local?: string;
};

export type TranscribingRoute = { chain: RecordingTranscriber[]; answer: VoiceAnswer };

export function resolveTranscribing(
  cfg: PlayerOneConfig,
  question: TranscribingQuestion = {},
  deps: RecordingTranscriberDeps = productionRecordingTranscriberDeps,
): TranscribingRoute {
  if (question.local) {
    // A transcriber on this machine takes the clip alone, so the list is not read.
    const step: VoiceStep = {
      step: "listening",
      provider: question.local,
      decidedBy: "config",
      fixed: true,
      candidates: [{ provider: question.local, access: "named" }],
      passedBy: [],
    };
    return { chain: [], answer: answerOf(question, step) };
  }
  const order = transcriptionKindOrder(cfg, deps);
  logKindRouteDecision("transcription", order);
  const chain = recordingTranscribersOf(order);
  const listed = chain.map((entry) => ({
    provider: entry.provider,
    ...(entry.model ? { model: entry.model } : {}),
    access: entry.allowed ? ("allowed" as const) : ("automatic" as const),
  }));
  // A transcriber the config names runs first, and the list's chain follows it.
  const first = question.configured ? { provider: question.configured } : chain[0];
  const step: VoiceStep = {
    step: "listening",
    ...(first ? { provider: first.provider } : {}),
    ...(!question.configured && chain[0]?.model ? { model: chain[0].model } : {}),
    decidedBy: question.configured ? "config" : "list",
    fixed: false,
    candidates: question.configured ? [{ provider: question.configured, access: "named" }, ...listed] : listed,
    passedBy: passedByOf(order.passedOver, "transcription"),
  };
  return { chain, answer: answerOf(question, step) };
}

function answerOf(question: TranscribingQuestion, step: VoiceStep): VoiceAnswer {
  return {
    fn: "transcription",
    ...(question.agentId ? { agentId: question.agentId } : {}),
    steps: [step],
    ...(step.candidates.length === 0
      ? { refusal: { code: "no_transcriber", message: RECORDING_TRANSCRIBER_REFUSAL } }
      : {}),
  };
}

/** The chain a transcription tries, first to last: the resolver's answer, logged once (resolver/log.ts). */
export function transcriptionChain(cfg: PlayerOneConfig, question: TranscribingQuestion = {}): RecordingTranscriber[] {
  const route = resolveTranscribing(cfg, question);
  logVoiceRoute(route.answer);
  return route.chain;
}
