import type { VoiceProviderVoiceRecord } from "@/gateway/voiceSettingsApi";
import type { AgentVoiceConfig } from "./useAgentVoice";

/**
 * The agent's saved voice in one line, as both of its voice homes say it: "Speaks as Aria (premade).", by the name
 * the provider's list gives, else the name saved with it, else its id, else its provider's default voice; with no voice
 * of its own, that it follows the voice lists.
 */
export function CurrentVoice({
  config,
  voices,
  ownVoice,
  providerLabel,
}: {
  config: AgentVoiceConfig;
  voices: readonly VoiceProviderVoiceRecord[];
  /** The agent has a voice of its own (the runtime's answer); without one, the voice lists decide. */
  ownVoice: boolean;
  providerLabel?: string;
}) {
  // With no voice of its own the lists decide which provider speaks, and with which of its voices (mai, 2026-11-16:
  // "No voice chosen, so it speaks with the provider's default" beside "follows the voice lists").
  if (!ownVoice) return <>No voice of its own: it follows the voice lists.</>;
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
  return providerLabel ? <>Speaks with {providerLabel}&apos;s default voice.</> : <>Speaks with its provider&apos;s default voice.</>;
}
