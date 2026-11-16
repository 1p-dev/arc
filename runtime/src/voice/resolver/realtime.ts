import type { KindOrder } from "../../agents/routing/kind-resolver.js";
import { splitKindKey } from "../../agents/routing/kind-sources.js";
import {
  FAST_VOICE_PROVIDER,
  OPENAI_REALTIME_DEFAULT_VOICE,
  realtimeVoicesFor,
} from "../../canon/voice-speech-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { AgentVoiceConfig } from "../config.js";
import { realtimeKindOrder } from "../realtime-kind.js";

/**
 * The rule that runs a call realtime (voice routing plan, section 02): the call mode, the agent's own (`callMode`,
 * which took the place of the Fast voice switch, `realtimeMode`), else the installation's (`agents.defaults.callMode`,
 * chained unless set); realtime runs on the first row of the Realtime list that can serve (`realtime-kind.ts`), and a
 * call whose mode is realtime with no row that can serve runs chained. The agent's mode is its own setting, and the
 * installation's the operator's, so either is the operator's choice under the billing consent guard (Frank,
 * 2026-11-16): the call runs on the row's connection as named.
 *
 * Read once, when a call starts; realtime-mode.ts builds the session it then runs (instructions, tools, opening,
 * context) from this choice.
 */
export type RealtimeCallChoice = {
  provider: typeof FAST_VOICE_PROVIDER;
  model: string;
  voice: string;
  /** The agent's own call mode (`fast-voice`) or the installation's default (`config`). */
  decidedBy: "fast-voice" | "config";
};

/** A call's mode: realtime (one speech-to-speech model) or chained (listening, thinking and speaking apart). */
export type CallMode = "chained" | "realtime";

/**
 * The agent's own call mode: its `callMode`, else, for a voice file written before it, its Fast voice switch
 * (`realtimeMode` true is realtime; off or absent names none). Undefined: the installation's default decides.
 */
export function agentCallMode(agentVoice: AgentVoiceConfig | null | undefined): CallMode | undefined {
  if (agentVoice?.callMode === "realtime" || agentVoice?.callMode === "chained") {
    return agentVoice.callMode;
  }
  return agentVoice?.realtimeMode === true ? "realtime" : undefined;
}

/** The mode a call of this agent runs in, and who chose it: the agent's own, else the installation's (chained unset). */
export function callModeOf(
  cfg: PlayerOneConfig | undefined,
  agentVoice: AgentVoiceConfig | null | undefined,
): { mode: CallMode; decidedBy: "agent" | "config" } {
  const own = agentCallMode(agentVoice);
  if (own) {
    return { mode: own, decidedBy: "agent" };
  }
  return { mode: cfg?.agents?.defaults?.callMode === "realtime" ? "realtime" : "chained", decidedBy: "config" };
}

/** Whether this agent's calls run realtime now: its call mode says so and a Realtime row can serve. */
export function realtimeVoiceEnabled(
  agentVoice: AgentVoiceConfig | null | undefined,
  connectedProviders: readonly string[],
  cfg?: PlayerOneConfig,
): boolean {
  return realtimeCallChoice(cfg, agentVoice, connectedProviders) !== undefined;
}

/**
 * The agent's own OpenAI voice when the catalogue's Realtime model speaks it,
 * else the default voice, else (should the model's row not list the default)
 * the row's first voice.
 */
export function realtimeVoiceFor(agentVoice: AgentVoiceConfig | null | undefined): string {
  const voices = realtimeVoicesFor(FAST_VOICE_PROVIDER) ?? [];
  const voice =
    agentVoice?.ttsProvider === FAST_VOICE_PROVIDER ? agentVoice.ttsVoiceId?.trim().toLowerCase() : undefined;
  if (voice && voices.includes(voice)) {
    return voice;
  }
  return voices.length === 0 || voices.includes(OPENAI_REALTIME_DEFAULT_VOICE)
    ? OPENAI_REALTIME_DEFAULT_VOICE
    : voices[0];
}

/**
 * The realtime model, provider and voice a call on this agent runs on, or undefined when it runs chained: its call
 * mode is realtime (the agent's, else the installation's) and the Realtime list has a row that can serve (its first,
 * fixed for the call). `decidedBy` is the agent's own mode (`fast-voice`, the level the pages name) or the
 * installation's (`config`).
 */
export function realtimeCallChoice(
  cfg: PlayerOneConfig | undefined,
  agentVoice: AgentVoiceConfig | null | undefined,
  connectedProviders: readonly string[],
  order: (connected: readonly string[]) => KindOrder = (connected) => realtimeKindOrder({ cfg, connected }),
): RealtimeCallChoice | undefined {
  const mode = callModeOf(cfg, agentVoice);
  if (mode.mode !== "realtime") {
    return undefined;
  }
  const row = order(connectedProviders).candidates[0];
  const split = row ? splitKindKey(row.key) : undefined;
  if (!split) {
    return undefined;
  }
  return {
    provider: FAST_VOICE_PROVIDER,
    model: split.model,
    voice: realtimeVoiceFor(agentVoice),
    decidedBy: mode.decidedBy === "agent" ? "fast-voice" : "config",
  };
}
