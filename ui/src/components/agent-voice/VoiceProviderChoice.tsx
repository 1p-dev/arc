import { useId } from "react";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { voiceProviderLabel } from "@/lib/voice-providers";
import type { AgentVoice } from "./useAgentVoice";

/**
 * Which provider's voices the picker shows, among the voice providers connected for voice (Frank, 2026-11-16: "how do
 * i select grok for using voice, i cant find anywhere to do it"). Choosing one only shows its voices; saving a voice
 * from it moves the agent's own voice there, which it speaks with on calls and in its spoken replies. Drawn only when
 * more than one provider is connected.
 */
export function VoiceProviderChoice({ voice }: { voice: AgentVoice }) {
  const labelId = useId();
  if (voice.providers.length < 2) return null;
  const own = voice.config.ttsProvider?.trim().toLowerCase() || undefined;
  const elsewhere = Boolean(voice.provider && own && voice.provider !== own);
  return (
    <div data-voice-provider-choice className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-3">
        <span id={labelId} className="text-sm font-medium text-foreground">
          Provider
        </span>
        <SegmentedFilter<string>
          label="Voice provider"
          value={voice.provider ?? ""}
          options={voice.providers.map((provider) => ({ value: provider, label: voiceProviderLabel(provider) }))}
          onChange={voice.chooseProvider}
          onCard
        />
      </div>
      {elsewhere ? (
        <p className="text-xs text-muted-foreground" data-voice-provider-moves>
          Saving a voice here makes this agent speak with {voiceProviderLabel(voice.provider ?? "")}
          {voice.config.sttProvider?.trim() ? ", and listen with it on calls" : ""}. While its calls are realtime, they
          stay on the Realtime list&apos;s model.
        </p>
      ) : null}
    </div>
  );
}
