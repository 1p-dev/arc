import { type AgentVoiceConfig, setAgentVoiceConfig } from "./config.js";

/**
 * An agent's own voice: the per-agent settings (`voice-config.json`) that take
 * its voice off the Voice Models lists. A stored speech provider binds its
 * spoken replies and calls to that provider; a stored voice, speech model,
 * speech-to-text provider or model binds its calls, because each names a
 * provider (the voice resolver: resolver/call-providers.ts `inferVoiceProvider`, resolver/speech.ts).
 * An agent with none of them follows the lists: Speech for spoken replies and
 * `audio_say`, Live calls for calls.
 *
 * "Follow the voice lists" (the agent's voice panel, `voice.config.set` with
 * `followLists`, `voice_setup` `follow_lists`) removes these fields and keeps
 * the rest: speed, instructions, language, narration stability and the Fast
 * voice switch are not a provider choice.
 */
export const AGENT_OWN_VOICE_FIELDS = [
  "ttsProvider",
  "ttsVoiceId",
  "ttsVoiceName",
  "ttsModel",
  "narrationModel",
  "sttProvider",
  "sttModel",
] as const satisfies ReadonlyArray<keyof AgentVoiceConfig>;

/** Whether the agent has a voice of its own, which some voice use follows instead of a list. */
export function hasOwnVoice(config: AgentVoiceConfig | null | undefined): boolean {
  return Boolean(
    config?.ttsProvider?.trim() ||
    config?.ttsVoiceId?.trim() ||
    config?.ttsModel?.trim() ||
    config?.sttProvider?.trim() ||
    config?.sttModel?.trim(),
  );
}

/** Drops the agent's own provider, voice and model pins, so its voice follows the lists. Safe to repeat. */
export function followVoiceLists(agentId: string, stateDir?: string): AgentVoiceConfig {
  return setAgentVoiceConfig(agentId, {}, stateDir, { remove: AGENT_OWN_VOICE_FIELDS });
}
