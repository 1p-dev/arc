import { useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { savedVoiceName } from "./voice-name";
import type { AgentVoice } from "./useAgentVoice";

/**
 * The agent's voice: its source and its picker, under one row that says the current choice in a line ("Isla ·
 * ElevenLabs", or that it follows the voice lists), closed until opened, while `folded`: always in Chat settings'
 * Calls tab, which keeps it short (mai, 2026-11-16: "the Calls tab is still the long one"), and on the agent's page
 * while Fast voice is on, when it decides only spoken replies outside calls (Frank, 2026-11-16: "when fast voice is on
 * then most of the rest of the stuff can be hidden"); opened then, one line says calls do not use it. Otherwise they
 * show with no row. They stay
 * mounted either way (hidden, never unmounted), so a choice not yet saved, a search or a filter survives folding and
 * Fast voice being switched. Nothing in them changes; they are only out of the way.
 */
export function SpokenRepliesFold({
  voice,
  folded,
  fastVoiceOn,
  unsaved,
  children,
}: {
  voice: AgentVoice;
  folded: boolean;
  /** Fast voice takes the calls: the row is the voice of spoken replies outside calls, and says so once opened. */
  fastVoiceOn: boolean;
  /** A voice is chosen in the list and not yet saved: the closed row says so, since Save is folded with it. */
  unsaved: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const shown = !folded || open;
  // Folded with Fast voice off (Chat settings' Calls tab), the row is the agent's voice for calls and replies alike.
  const label = fastVoiceOn ? "Spoken replies (outside calls)" : "Voice";
  return (
    <Collapsible open={shown} onOpenChange={setOpen} data-spoken-replies-fold={folded ? "folded" : "shown"} className="space-y-4">
      {folded ? (
        <CollapsibleTrigger className="group flex w-full max-w-2xl items-center gap-2 rounded-lg text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11">
          <ChevronDown
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground transition-transform duration-200 group-data-[state=open]:rotate-180 motion-reduce:transition-none"
          />
          <span className="shrink-0 font-medium text-foreground">{label}</span>
          <span data-spoken-replies-summary className="ml-auto min-w-0 truncate text-xs text-muted-foreground">
            <SpokenRepliesSummary voice={voice} />
            {unsaved ? " · Not saved" : ""}
          </span>
        </CollapsibleTrigger>
      ) : null}
      <CollapsibleContent forceMount hidden={!shown} className="space-y-5">
        {fastVoiceOn ? (
          <p data-spoken-replies-note className="max-w-2xl text-xs leading-[18px] text-muted-foreground">
            Its calls run realtime, on what Realtime with names. This voice speaks the agent&apos;s replies outside
            calls.
          </p>
        ) : null}
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

/** The fold's line: the agent's own voice and its provider, or that it follows the voice lists. */
function SpokenRepliesSummary({ voice }: { voice: AgentVoice }) {
  if (!voice.ownVoice) return <>Follows the voice lists</>;
  const name = savedVoiceName(voice.config, voice.voices) ?? voice.config.ttsVoiceId ?? "Provider's default voice";
  return <>{voice.providerLabel ? `${name} · ${voice.providerLabel}` : name}</>;
}
