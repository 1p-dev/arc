import type { VoiceProviderVoiceRecord } from "@/gateway/voiceSettingsApi";
import type { AgentVoiceConfig } from "./useAgentVoice";

/** The saved voice's name: the provider's list's, else the name saved with it; undefined for none, or an id alone. */
export function savedVoiceName(config: AgentVoiceConfig, voices: readonly VoiceProviderVoiceRecord[]): string | undefined {
  return voices.find((entry) => entry.voiceId === config.ttsVoiceId)?.name ?? config.ttsVoiceName;
}

/**
 * The agent's saved voice in one line, as both of its voice homes say it: "Speaks as Aria (premade).", by the name
 * the provider's list gives, else the name saved with it, else its id, else that it speaks with the provider's default.
 */
export function CurrentVoice({ config, voices }: { config: AgentVoiceConfig; voices: readonly VoiceProviderVoiceRecord[] }) {
  const saved = voices.find((entry) => entry.voiceId === config.ttsVoiceId);
  if (saved) {
    return (
      <>
        Speaks as <span className="font-medium text-foreground">{saved.name}</span>
        {saved.category ? ` (${saved.category})` : ""}.
      </>
    );
  }
  if (config.ttsVoiceName) {
    return (
      <>
        Speaks as <span className="font-medium text-foreground">{config.ttsVoiceName}</span>.
      </>
    );
  }
  if (config.ttsVoiceId) {
    return (
      <>
        Voice ID: <span className="font-mono text-foreground">{config.ttsVoiceId}</span>
      </>
    );
  }
  return <>No voice chosen, so it speaks with the provider&apos;s default.</>;
}
