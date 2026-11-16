import { useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { savedVoiceName } from "./CurrentVoice";
import type { AgentVoice } from "./useAgentVoice";

/**
 * What the agent's voice still decides while Fast voice is on: its spoken replies outside calls, since Fast voice
 * takes the calls (Frank, 2026-11-16: "when fast voice is on then most of the rest of the stuff can be hidden"). The
 * voice's source and its picker fold under one row that says the current choice in a line ("Isla · ElevenLabs", or
 * that it follows the voice lists), closed until opened. Nothing in it changes; it is only out of the way.
 */
export function SpokenRepliesFold({ voice, children }: { voice: AgentVoice; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} data-spoken-replies-fold className="space-y-4">
      <CollapsibleTrigger className="group flex w-full max-w-2xl items-center gap-2 rounded-lg text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11">
        <ChevronDown
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground transition-transform duration-200 group-data-[state=open]:rotate-180 motion-reduce:transition-none"
        />
        <span className="shrink-0 font-medium text-foreground">Spoken replies (outside calls)</span>
        <span data-spoken-replies-summary className="ml-auto min-w-0 truncate text-xs text-muted-foreground">
          <SpokenRepliesSummary voice={voice} />
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-5">{children}</CollapsibleContent>
    </Collapsible>
  );
}

/** The fold's line: the agent's own voice and its provider, or that it follows the voice lists. */
function SpokenRepliesSummary({ voice }: { voice: AgentVoice }) {
  if (!voice.ownVoice) return <>Follows the voice lists</>;
  const name = savedVoiceName(voice.config, voice.voices) ?? "Provider's default voice";
  return <>{voice.providerLabel ? `${name} · ${voice.providerLabel}` : name}</>;
}
