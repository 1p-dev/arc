import { useMemo } from "react";
import { voiceProviderLabel } from "@/lib/voice-providers";
import { useAgentsMonitor } from "@/monitors/hooks";
import { builtInVoiceName } from "./agent-voice-words";
import { notVoiced } from "./not-voiced";
import type { AgentVoiceNow } from "./useAgentVoiceNow";
import { useProviderVoices } from "./useProviderVoices";
import { useStandardVoice } from "./useStandardVoice";

/**
 * Standard voice as the Change window offers it: who it is now, and a sample to hear before going back to it. The
 * runtime answers what one agent uses, so for an agent with a voice of its own the standard voice is read from another
 * agent that uses it. With none, only the service that leads the order is known.
 */
export function useStandardVoiceChoice(now: AgentVoiceNow): AgentVoiceNow["standard"] {
  const { data } = useAgentsMonitor();
  const { ownVoice, providers } = now.voice;
  const others = useMemo(
    () => (ownVoice ? (data?.agents ?? []).filter((agent) => !notVoiced(agent)).map((agent) => agent.id) : []),
    [data, ownVoice],
  );
  const { provider, voice } = useStandardVoice(others, "", "replies");
  const voices = useProviderVoices(provider && providers.includes(provider) ? provider : undefined);
  if (!ownVoice || !provider || !voice) return now.standard;
  const spoken = voices.find((entry) => entry.voiceId === voice);
  const name = spoken?.name ?? builtInVoiceName(voice);
  if (!name) return now.standard;
  return {
    line: `${name} on ${voiceProviderLabel(provider)} now. Follows Services.`,
    sample: spoken?.previewUrl ? { voiceId: spoken.voiceId, name, url: spoken.previewUrl } : undefined,
  };
}
