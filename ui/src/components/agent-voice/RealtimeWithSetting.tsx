import { useId } from "react";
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
import { cn } from "@/lib/utils";
import { realtimeVoiceName, type AgentVoice } from "./useAgentVoice";

const DEFAULT = "default";

/** One choice per provider and voice; a voice id holds no colon. */
const choiceOf = (provider: string, voice: string) => `${provider}:${voice}`;

/**
 * Realtime with: the provider and voice the agent's realtime calls run on, right under Call mode while its calls are
 * realtime (the operator, 2026-11-17: "can't find where to make an agent's realtime calls run on Grok"). One choice:
 * Default, the installation's Realtime list (or the agent's own voice's provider when that list has it), or a voice of
 * a provider the runtime says can serve now (`voice.config.get` with `realtimeWith`), grouped by provider and its
 * realtime model. Saving writes the agent's `realtimeProvider` and `realtimeVoice`, which the voice resolver reads when
 * a call starts. A saved provider that cannot serve now stays shown, marked so; its calls run as Default meanwhile.
 */
export function RealtimeWithSetting({
  realtimeWith,
  className,
}: {
  realtimeWith: AgentVoice["realtimeWith"];
  className?: string;
}) {
  const noteId = useId();
  const { provider, voice, options } = realtimeWith;
  const saved = provider ? options.find((option) => option.provider === provider) : undefined;
  // The saved voice, else the one a call there speaks with.
  const savedVoice = saved ? (voice && saved.voices.includes(voice) ? voice : saved.defaultVoice) : voice;
  const value = provider ? choiceOf(provider, savedVoice ?? "") : DEFAULT;
  const shown = provider
    ? `${voiceProviderLabel(provider)}${savedVoice ? `, ${realtimeVoiceName(savedVoice)}` : ""}`
    : "Default";
  const choose = (next: string) => {
    if (next === DEFAULT) {
      void realtimeWith.choose(null);
      return;
    }
    const at = next.indexOf(":");
    void realtimeWith.choose({ provider: next.slice(0, at), voice: next.slice(at + 1) });
  };

  return (
    <div data-realtime-with-setting className={cn("space-y-2", className)}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
        <span className="text-sm font-medium text-foreground">Realtime with</span>
        <Select value={value} onValueChange={choose} disabled={realtimeWith.saving}>
          <SelectTrigger
            aria-label="Realtime with"
            aria-describedby={noteId}
            className="h-11 w-full text-sm sm:h-9 sm:w-64"
            data-realtime-with-select
          >
            <SelectValue>{shown}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={DEFAULT}>Default</SelectItem>
            {options.map((option) => (
              <SelectGroup key={option.provider} data-realtime-with-provider={option.provider}>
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
                  {shown} (cannot serve now)
                </SelectItem>
              </SelectGroup>
            ) : null}
          </SelectContent>
        </Select>
      </div>
      <p id={noteId} className="text-xs text-muted-foreground">
        The model and voice its realtime calls run on. Default takes the first of the Realtime list that can serve
        (Voice Models, Calls), or its own voice&apos;s provider when that list has it.
        {provider && !saved
          ? ` ${voiceProviderLabel(provider)} cannot run realtime calls now, so they run as Default until it can.`
          : ""}
      </p>
    </div>
  );
}
