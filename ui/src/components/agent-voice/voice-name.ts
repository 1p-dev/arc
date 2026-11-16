import type { VoiceProviderVoiceRecord } from "@/gateway/voiceSettingsApi";
import type { AgentVoiceConfig } from "./useAgentVoice";

/** The saved voice's name: the provider's list's, else the name saved with it; undefined for none, or an id alone. */
export function savedVoiceName(config: AgentVoiceConfig, voices: readonly VoiceProviderVoiceRecord[]): string | undefined {
  return voices.find((entry) => entry.voiceId === config.ttsVoiceId)?.name ?? config.ttsVoiceName;
}
