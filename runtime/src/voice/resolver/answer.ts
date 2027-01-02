/**
 * The voice resolver's answer (voice-routing plan, section 03,
 * `private-repo/1p/plans/voice-routing/sections/03-the-resolver.md`).
 *
 * Every voice path asks one question, "what will this agent use for this
 * function, and why", and the resolver answers it the same way for each: the
 * gates first (what may be used at all), then who chooses, highest first: the
 * request, the agent's own, the list. The call path, spoken replies,
 * `audio_say`, the phone plugin's speech and transcription take their choice
 * from it; the log line, `voice.config.get` with `route`, the pages and the
 * `models` tool's `voice` read show the same answer.
 *
 * Routing metadata only: provider and model ids, voice ids, levels and short
 * reasons. Never a word of what was said, and never a key.
 */

/** The voice functions (section 01): what is being done, which decides the steps it needs. */
export type VoiceFunction =
  /** A written reply also sent as audio: voice replies on channels, the `tts` tool, Talk. */
  | "spoken-reply"
  /** Audio the agent makes on purpose, played in the chat. */
  | "audio-say"
  /** `audio_say` on the provider's narration model. */
  | "narration"
  /** The bundled phone plugin's speech, in a telephone format. */
  | "phone-speech"
  /** Voice notes, chat recordings and audio attachments turned into text. */
  | "transcription"
  /** A live call: chained (listen, the agent thinks, speak) or realtime (one speech-to-speech model). */
  | "call";

export const VOICE_FUNCTIONS: readonly VoiceFunction[] = [
  "spoken-reply",
  "audio-say",
  "narration",
  "phone-speech",
  "transcription",
  "call",
];

/**
 * Who decided a step, highest first. `request`: the call itself named it (an
 * argument, a directive, the Voice Harness's profile, Talk's provider).
 * `agent`: the agent's own voice or settings. `call-mode`: the agent's own call mode (once Fast
 * voice switch, which takes a call to OpenAI Realtime. `call`: a reconnect
 * stays on what its call started on. `list`: the Voice Models list for the
 * step. `config`: a transcriber the config names, or one on this machine,
 * which runs before the list. `fixed`: written into the code (the phone
 * plugin's listening).
 */
export type VoiceLevel = "request" | "agent" | "call-mode" | "call" | "list" | "config" | "fixed";

/** The three capabilities a function is built from (section 01). */
export type VoiceStepName = "listening" | "speaking" | "conversing";

/**
 * How a step's account is chosen, which the provider access seam is told:
 * `named` is the operator's own choice (the request, the agent's stored voice,
 * Fast voice, a reconnect), which a kept-out account may serve; `allowed` is a
 * list row the operator allowed, which a kept-out account serves only when it
 * cannot bill; `automatic` is the list by itself, which a kept-out account
 * never serves (Frank, 2026-11-16: the billing consent guard).
 */
export type VoiceStepAccess = "named" | "allowed" | "automatic";

/** One provider a step may run on, in the order it is tried. */
export type VoiceCandidate = { provider: string; model?: string; access: VoiceStepAccess };

/** A row the step passed by, and why, in a few fixed words. */
export type VoicePassedBy = { key: string; why: string };

export type VoiceStep = {
  step: VoiceStepName;
  /** The first choice; absent when nothing can serve. */
  provider?: string;
  model?: string;
  /** Absent: the provider's house voice. */
  voice?: string;
  decidedBy: VoiceLevel;
  /** Nothing else serves when the choice cannot: the request's, the agent's own and a call's choices are fixed. */
  fixed: boolean;
  /** The providers tried, first to last; one when the choice is fixed. */
  candidates: VoiceCandidate[];
  passedBy: VoicePassedBy[];
  /** A model the step was given that it cannot use here, and the one it uses instead. */
  replaced?: { model: string; by?: string; why: string };
};

/**
 * A function that cannot run, with the sentence a person is shown. `agentMessage` is what the voice tool tells the agent
 * when that differs: the tool action that changes it, which a person has no use for.
 */
export type VoiceRefusal = { code: string; message: string; agentMessage?: string; provider?: string };

export type VoiceAnswer = {
  fn: VoiceFunction;
  agentId?: string;
  /** A call's mode. */
  mode?: "chained" | "realtime";
  steps: VoiceStep[];
  refusal?: VoiceRefusal;
};

/** The step a function's answer holds for `name`, if any. */
export function stepOf(answer: VoiceAnswer, name: VoiceStepName): VoiceStep | undefined {
  return answer.steps.find((step) => step.step === name);
}

/** The access a step's first candidate was chosen with, from the level that decided it. */
export function accessFor(decidedBy: VoiceLevel, allowed: boolean): VoiceStepAccess {
  if (decidedBy === "list") {
    return allowed ? "allowed" : "automatic";
  }
  return "named";
}
