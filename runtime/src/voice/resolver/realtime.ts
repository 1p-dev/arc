import type { KindOrder } from "../../agents/routing/kind-resolver.js";
import { splitKindKey } from "../../agents/routing/kind-sources.js";
import {
  FAST_VOICE_PROVIDER,
  NO_VOICE_BOT_CAPABILITIES,
  REALTIME_DEFAULT_VOICE,
  realtimeVoicesFor,
  type VoiceBotSupports,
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
 * Which row: the Realtime list's first that can serve, except that an agent whose own voice is on a provider with a
 * row that can serve runs on that provider's row (its own voice outranks the lists, as on a chained call). The rows
 * are those of the providers the connected voice-bot runs realtime on (`realtimeCallProviders`).
 *
 * Read once, when a call starts; realtime-mode.ts builds the session it then runs (instructions, tools, opening,
 * context) from this choice.
 */
export type RealtimeCallChoice = {
  /** The provider the row is on: OpenAI, or xAI on a voice-bot that runs it. */
  provider: string;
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
 * The agent's own voice on `provider` when the catalogue's Realtime model there speaks it, else the provider's
 * default voice (`REALTIME_DEFAULT_VOICE`), else (should the model's row not list the default) the row's first voice.
 */
export function realtimeVoiceFor(
  agentVoice: AgentVoiceConfig | null | undefined,
  provider: string = FAST_VOICE_PROVIDER,
): string {
  const voices = realtimeVoicesFor(provider) ?? [];
  const voice = agentVoice?.ttsProvider === provider ? agentVoice.ttsVoiceId?.trim().toLowerCase() : undefined;
  if (voice && voices.includes(voice)) {
    return voice;
  }
  const fallback = REALTIME_DEFAULT_VOICE[provider] ?? REALTIME_DEFAULT_VOICE[FAST_VOICE_PROVIDER];
  return voices.length === 0 || voices.includes(fallback) ? fallback : voices[0];
}

/**
 * The realtime model, provider and voice a call on this agent runs on, or undefined when it runs chained: its call
 * mode is realtime (the agent's, else the installation's) and the Realtime list has a row that can serve (its first,
 * fixed for the call; the agent's own voice provider's row first when it has one). `decidedBy` is the agent's own
 * mode (`fast-voice`, the level the pages name) or the installation's (`config`). `supports` is what the connected
 * voice-bot announced: which providers' rows it can run.
 */
export function realtimeCallChoice(
  cfg: PlayerOneConfig | undefined,
  agentVoice: AgentVoiceConfig | null | undefined,
  connectedProviders: readonly string[],
  order?: (connected: readonly string[]) => KindOrder,
  supports: VoiceBotSupports = NO_VOICE_BOT_CAPABILITIES,
): RealtimeCallChoice | undefined {
  const mode = callModeOf(cfg, agentVoice);
  if (mode.mode !== "realtime") {
    return undefined;
  }
  const own = agentVoice?.ttsProvider?.trim().toLowerCase();
  // The agent's own voice provider's pick joins the order for this agent's calls even while it is below the line.
  const candidates = (
    order ?? ((connected) => realtimeKindOrder({ cfg, connected, supports, ...(own ? { ownProvider: own } : {}) }))
  )(connectedProviders).candidates;
  const row = (own ? candidates.find((candidate) => candidate.provider === own) : undefined) ?? candidates[0];
  const split = row ? splitKindKey(row.key) : undefined;
  if (!split) {
    return undefined;
  }
  return {
    provider: split.provider,
    model: split.model,
    voice: realtimeVoiceFor(agentVoice, split.provider),
    decidedBy: mode.decidedBy === "agent" ? "fast-voice" : "config",
  };
}
