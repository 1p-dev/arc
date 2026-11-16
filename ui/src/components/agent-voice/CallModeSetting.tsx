import { useId } from "react";
import { Badge } from "@/components/ui/badge";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { cn } from "@/lib/utils";
import type { AgentVoice } from "./useAgentVoice";

type Choice = "default" | "chained" | "realtime";

/**
 * The agent's own call mode (voice routing phase 3; #821, once the "Fast voice" switch), the same three choices as the
 * installation's Call mode on Voice Models › Calls: Default follows the installation's, Listen, think, speak runs the
 * agent itself, Realtime runs one speech-to-speech model of the Realtime list (Beta). Drawn the same in both of the
 * agent's voice homes, its Voice section and Chat settings › All chats › Voice › Calls, and first, since a realtime
 * call decides how the agent's calls run (Frank, 2026-11-16); Realtime with, under it, names the provider and voice.
 * Realtime can be chosen while a provider can run a realtime call: OpenAI's connection serving voice and live calls, or
 * xAI's where the voice-bot runs it (Realtime with's options); once chosen it can always be changed back.
 */
export function CallModeSetting({ fastVoice, className }: { fastVoice: AgentVoice["fastVoice"]; className?: string }) {
  const id = useId();
  const noteId = useId();
  const value: Choice = fastVoice.mode ?? "default";
  const realtimeBlocked = !fastVoice.available && value !== "realtime";
  return (
    <div data-call-mode-setting className={cn("space-y-2", className)}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-foreground">Call mode</span>
          <Badge variant="outline" className="text-[10px]" title="Realtime is still being tested">
            Realtime is Beta
          </Badge>
        </div>
        <SegmentedFilter<Choice>
          label="Call mode"
          describedBy={`${id} ${noteId}`}
          value={value}
          disabled={fastVoice.saving}
          options={[
            { value: "default", label: "Default" },
            { value: "chained", label: "Listen, think, speak" },
            { value: "realtime", label: "Realtime", disabled: realtimeBlocked },
          ]}
          onChange={(next) => void fastVoice.setMode(next === "default" ? null : next)}
        />
      </div>
      <p id={id} className="text-xs text-muted-foreground">
        Default follows the installation&apos;s call mode. Listen, think, speak: the agent listens, thinks with its own
        model and speaks with its own voice. Realtime: one speech-to-speech model hears, thinks and speaks, faster but
        not the agent itself.
      </p>
      {!fastVoice.available && !fastVoice.realtimeProviderConnected && (
        <p id={noteId} className="text-xs text-muted-foreground">
          Connect OpenAI or xAI (Grok) for voice to choose Realtime.
        </p>
      )}
      {!fastVoice.available && !fastVoice.openAiConnected && fastVoice.realtimeProviderConnected && (
        <p id={noteId} className="text-xs text-muted-foreground">
          Realtime on xAI (Grok) needs a voice service that runs it. Connect OpenAI for voice, or update the voice
          service.
        </p>
      )}
      {fastVoice.openAiConnected && !fastVoice.available && (
        <p id={noteId} className="text-xs text-muted-foreground">
          Realtime needs OpenAI connected without an endpoint of its own, since live calls reach OpenAI only at its
          public address.
        </p>
      )}
    </div>
  );
}
