import { useId } from "react";
import { realtimeVoiceName, type AgentVoice } from "@/components/agent-voice/useAgentVoice";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { voiceProviderLabel } from "@/lib/voice-providers";

const DEFAULT = "default";

/** One choice per provider and voice; a provider's id holds no colon. */
const choiceOf = (provider: string, voice: string) => `${provider}:${voice}`;

/**
 * Voice on fast calls: the live model's provider and voice, shown while the agent's calls are fast. Default is the
 * installation's live model (or its own voice's service, when that runs one). Only what the runtime says can serve now
 * is offered; a saved one that can't stays shown, marked so, and its calls run as Default until it can.
 */
export function FastCallVoice({ realtimeWith }: { realtimeWith: AgentVoice["realtimeWith"] }) {
  const labelId = useId();
  const { provider, voice, options, saving, choose } = realtimeWith;
  const saved = provider ? options.find((option) => option.provider === provider) : undefined;
  // The saved voice, else the one a call there speaks with.
  const savedVoice = saved ? (voice && saved.voices.includes(voice) ? voice : saved.defaultVoice) : voice;
  const value = provider ? choiceOf(provider, savedVoice ?? "") : DEFAULT;
  const shown = provider
    ? [savedVoice ? realtimeVoiceName(savedVoice) : "", voiceProviderLabel(provider)].filter(Boolean).join(" · ")
    : "Default";

  const pick = (next: string) => {
    if (next === DEFAULT) {
      void choose(null);
      return;
    }
    const at = next.indexOf(":");
    void choose({ provider: next.slice(0, at), voice: next.slice(at + 1) });
  };

  return (
    <div data-fast-call-voice className="flex flex-wrap items-center gap-2 pt-3">
      <span id={labelId} className="text-xs font-medium text-foreground">
        Voice on fast calls
      </span>
      <Select value={value} onValueChange={pick} disabled={saving}>
        <SelectTrigger aria-labelledby={labelId} className="h-8 w-52 max-w-full text-xs [@media(pointer:coarse)]:h-11">
          <SelectValue>{shown}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={DEFAULT}>Default</SelectItem>
          {options.map((option) => (
            <SelectGroup key={option.provider}>
              <SelectSeparator />
              <SelectLabel className="text-xs font-medium text-muted-foreground">
                {voiceProviderLabel(option.provider)}
                {option.modelName ? ` · ${option.modelName}` : ""}
              </SelectLabel>
              {option.voices.map((id) => (
                <SelectItem key={id} value={choiceOf(option.provider, id)}>
                  {realtimeVoiceName(id)}
                  {id === option.defaultVoice ? " (default)" : ""}
                </SelectItem>
              ))}
            </SelectGroup>
          ))}
          {provider && !saved ? (
            <SelectGroup>
              <SelectSeparator />
              <SelectItem value={value} disabled>
                {shown} (can’t serve now)
              </SelectItem>
            </SelectGroup>
          ) : null}
        </SelectContent>
      </Select>
    </div>
  );
}
