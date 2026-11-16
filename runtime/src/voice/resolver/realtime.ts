import {
  FAST_VOICE_PROVIDER,
  OPENAI_REALTIME_DEFAULT_VOICE,
  realtimeVoicesFor,
} from "../../canon/voice-speech-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { AgentVoiceConfig } from "../config.js";
import { defaultVoiceModelFor } from "../voice-models.js";

/**
 * The rule that runs a call realtime (Fast voice, beta): the agent's own switch
 * (`realtimeMode` in its voice config), while OpenAI's connection can serve
 * voice and the installation's voice models or the model catalogue name an
 * OpenAI speech-to-speech model. The switch is the agent's own setting, so it
 * is the operator's choice under the billing consent guard (Frank,
 * 2026-11-16): the call runs on OpenAI's connection as named.
 *
 * Read once, when a call starts; realtime-mode.ts builds the session it then
 * runs (instructions, tools, opening, context) from this choice.
 */
export type RealtimeCallChoice = { provider: typeof FAST_VOICE_PROVIDER; model: string; voice: string };

/** Whether this agent's calls run on OpenAI Realtime: its switch is on and OpenAI's connection can serve voice. */
export function realtimeVoiceEnabled(
  agentVoice: AgentVoiceConfig | null | undefined,
  connectedProviders: readonly string[],
): boolean {
  return agentVoice?.realtimeMode === true && connectedProviders.includes(FAST_VOICE_PROVIDER);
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

/** The realtime model, provider and voice a call on this agent runs on, or undefined when it runs chained. */
export function realtimeCallChoice(
  cfg: PlayerOneConfig | undefined,
  agentVoice: AgentVoiceConfig | null | undefined,
  connectedProviders: readonly string[],
): RealtimeCallChoice | undefined {
  if (!realtimeVoiceEnabled(agentVoice, connectedProviders)) {
    return undefined;
  }
  const model = defaultVoiceModelFor(cfg, "realtimeVoice", FAST_VOICE_PROVIDER);
  return model ? { provider: FAST_VOICE_PROVIDER, model, voice: realtimeVoiceFor(agentVoice) } : undefined;
}
