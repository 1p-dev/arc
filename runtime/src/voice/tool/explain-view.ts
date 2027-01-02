import type { VoiceAnswer, VoiceFunction, VoiceStep } from "../resolver/answer.js";
import type { AgentVoiceExplanation } from "../resolver/explain.js";

/**
 * The `voice` tool's `explain`: the voice resolver's answer for an agent, each
 * step with the call that changes the level that decided it (voice-routing
 * plan, section 04: "explain first, then change the level that decided, never a
 * level below it"). The answer is the one the call log, the pages and
 * `voice.config.get` give.
 */

/**
 * The list a step reads, as the `voice` tool names it: a chained call listens from Listening on calls and speaks from
 * Speech (voice routing phase 3); a realtime call converses on Realtime.
 */
function listOf(fn: VoiceFunction, step: VoiceStep): "speech" | "transcription" | "calls-listening" | "realtime" {
  if (fn === "transcription") {
    return "transcription";
  }
  if (fn === "call" && step.step === "listening") {
    return "calls-listening";
  }
  return fn === "call" && step.step === "conversing" ? "realtime" : "speech";
}

/** A realtime call whose Realtime with names a provider that cannot serve: the step's passedBy says why. */
function namedCannotServe(step: VoiceStep): string {
  const named = step.step === "conversing" ? step.passedBy[0]?.key : undefined;
  return named
    ? `its Realtime with names ${named}, which cannot serve now (passedBy says why), so Default decided: `
    : "";
}

/** The call that changes what decided this step, at that level. */
function changeFor(fn: VoiceFunction, step: VoiceStep, agentId: string): string {
  switch (step.decidedBy) {
    case "agent":
      if (fn === "call" && step.step === "conversing") {
        return `its own Realtime with: Voice on fast calls on Admin > Voice, or voice(action=set_voice, agent=${agentId}, realtimeProvider, realtimeVoice); voice(action=clear_voice, agent=${agentId}, setting=realtime-with) returns it to Default, the Realtime list`;
      }
      return fn === "call" && step.step === "listening"
        ? `what its calls listen with is its own (set_voice with a provider sets it to that provider); voice(action=clear_voice, agent=${agentId}, setting=listens-with) leaves it to Listening on calls`
        : `voice(action=clear_voice, agent=${agentId}) makes it follow the lists; voice(action=set_voice, agent=${agentId}, provider, voiceId) changes its own voice`;
    case "call-mode": {
      const passed = namedCannotServe(step);
      return `${passed}the agent's call mode, realtime: When you call it on Admin > Voice, or voice(action=set_voice, agent=${agentId}, callMode=chained); voice(action=clear_voice, agent=${agentId}, setting=call-mode) leaves it to the installation's. ${passed ? "As Default" : "Its Realtime with is Default"}, the row is its own voice's provider's when the Realtime list has one, else the list's first: voice(action=order, list=realtime), or voice(action=set_voice, agent=${agentId}, realtimeProvider, realtimeVoice) names the provider and voice for this agent`;
    }
    case "request":
      return "the call itself named it";
    case "call":
      return "a reconnect stays on its call's choices; the next call decides afresh";
    case "config":
      // A call that runs realtime by the installation's call mode, or a transcriber the config names.
      return fn === "call"
        ? `${namedCannotServe(step)}the installation's call mode, realtime (agents.defaults.callMode, Admin > Voice > Services, Kind of call); voice(action=set_voice, agent=${agentId}, callMode=chained) gives this agent its own, and voice(action=set_voice, agent=${agentId}, realtimeProvider, realtimeVoice) names the provider and voice its realtime calls run on`
        : "the operator's transcribers in the config (tools.media.audio), or one installed on this machine";
    case "fixed":
      return "fixed in the code";
    default:
      // Transcription is ordered on its page; the tool reads it.
      return listOf(fn, step) === "transcription"
        ? "the operator orders Transcription on Admin > Voice > Services, Voice notes; voice(action=list, list=transcription) shows it"
        : `voice(action=order, list=${listOf(fn, step)}, order=[...]) moves a row; voice(action=list, list=${listOf(fn, step)}) shows them`;
  }
}

function stepView(fn: VoiceFunction, step: VoiceStep, agentId: string) {
  return {
    step: step.step,
    ...(step.provider ? { provider: step.provider } : {}),
    ...(step.model ? { model: step.model } : {}),
    ...(step.voice ? { voice: step.voice } : {}),
    decidedBy: step.decidedBy,
    // A fixed choice is used or the function does not run; one that fails over tries the next candidate.
    ...(step.fixed ? { fixed: true } : { failsOverTo: step.candidates.slice(1).map((entry) => entry.provider) }),
    ...(step.passedBy.length > 0 ? { passedBy: step.passedBy } : {}),
    ...(step.replaced ? { replaced: step.replaced } : {}),
    change: changeFor(fn, step, agentId),
  };
}

function answerView(answer: VoiceAnswer, agentId: string) {
  // A realtime call is one speech-to-speech model that hears, thinks and speaks (dev host roll 99): it shows as that one
  // step, as the Calls tab shows it, not as the listening and speaking a chained call would take.
  const conversing = answer.mode === "realtime" ? answer.steps.filter((step) => step.step === "conversing") : [];
  const steps = conversing.length > 0 ? conversing : answer.steps;
  return {
    ...(answer.mode ? { mode: answer.mode } : {}),
    steps: steps.map((step) => stepView(answer.fn, step, agentId)),
    ...(answer.refusal ? { refused: answer.refusal.agentMessage ?? answer.refusal.message } : {}),
  };
}

export const VOICE_FUNCTION_WORDS: Readonly<Record<VoiceFunction, string>> = {
  "spoken-reply": "a written reply also sent as audio (channels, the tts tool, Talk)",
  "audio-say": "audio_say: a clip played in the chat",
  narration: "audio_say with model=narration",
  "phone-speech": "the bundled phone plugin's speech",
  transcription: "voice notes, recordings and audio attachments",
  call: "a live call started from a chat",
};

/** Every function's answer, or the one asked for. */
export function explainView(explanation: AgentVoiceExplanation, only?: VoiceFunction) {
  const functions = only ? [only] : (Object.keys(explanation.answers) as VoiceFunction[]);
  return {
    agentId: explanation.agentId,
    ownVoice: explanation.ownVoice,
    functions: Object.fromEntries(
      functions.map((fn) => [
        fn,
        { what: VOICE_FUNCTION_WORDS[fn], ...answerView(explanation.answers[fn], explanation.agentId) },
      ]),
    ),
    note: "decidedBy, highest first: request (the call named it), agent (its own voice or settings; on a realtime call, its Realtime with), call-mode (its own call mode ran the call realtime), call (a reconnect), list (the order on Admin > Voice > Services), config (the installation's call mode, or a transcriber the config names or one on this machine). Change the level that decided, never one below it: a list order does not move an agent with its own voice. Spoken replies speak with the agent's own voice and model on its provider, as calls do; a free ElevenLabs plan that refuses the voice gets a premade one, and the reply says so.",
  };
}
