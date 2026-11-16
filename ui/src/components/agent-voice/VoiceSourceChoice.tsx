import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import type { AgentVoice } from "./useAgentVoice";

type Source = "own" | "lists";

/**
 * Where the agent's voice comes from, in both of its voice homes: its own voice, which its calls and spoken replies
 * use whatever the Voice Models lists say, or the lists (Speech for spoken replies, Live calls for calls). The
 * runtime says which holds (`ownVoice`). Choosing the lists clears the agent's own provider, voice and model pins at
 * once; choosing its own voice waits for a voice to be chosen below and saved, since a voice is what makes it its own.
 * Each choice says itself in one line, and the lists' pages, linked from it, say how each list chooses (Frank,
 * 2026-11-16: the Voice page "has gotten a bit messy"). While Fast voice is on, this sits in the editor's "Spoken
 * replies (outside calls)" fold, since Fast voice takes the calls whichever is chosen here.
 */
export function VoiceSourceChoice({ voice, className }: { voice: AgentVoice; className?: string }) {
  const id = useId();
  const [pendingOwn, setPendingOwn] = useState(false);
  const current: Source = voice.ownVoice ? "own" : "lists";
  const shown: Source = pendingOwn && !voice.ownVoice ? "own" : current;

  const choose = (next: string) => {
    if (next === "own") {
      setPendingOwn(true);
      return;
    }
    setPendingOwn(false);
    if (voice.ownVoice) void voice.followLists();
  };

  return (
    <div data-voice-source={current} className={className}>
      <p id={`${id}-label`} className="text-sm font-medium text-foreground">
        Where this agent&apos;s voice comes from
      </p>
      <RadioGroup
        aria-labelledby={`${id}-label`}
        value={shown}
        onValueChange={choose}
        disabled={voice.saving}
        className="mt-2 gap-3"
      >
        <label htmlFor={`${id}-own`} className="flex items-start gap-2.5">
          <RadioGroupItem id={`${id}-own`} value="own" className="mt-0.5" />
          <span className="min-w-0 space-y-0.5">
            <span className="block text-sm text-foreground">Use this agent&apos;s own voice</span>
            <span className="block text-xs text-muted-foreground">
              {current === "own" ? "The voice below, whatever the voice lists say." : "Choose a voice below and save it."}
            </span>
          </span>
        </label>
        <label htmlFor={`${id}-lists`} className="flex items-start gap-2.5">
          <RadioGroupItem id={`${id}-lists`} value="lists" className="mt-0.5" />
          <span className="min-w-0 space-y-0.5">
            <span className="block text-sm text-foreground">Follow the voice lists</span>
            <span className="block text-xs text-muted-foreground">
              The first that can serve on{" "}
              <Link to="/admin/voice" className="underline underline-offset-2 hover:text-foreground">
                Speech
              </Link>
              , for replies and calls, and on{" "}
              <Link to="/admin/voice/transcription" className="underline underline-offset-2 hover:text-foreground">
                Listening on calls
              </Link>
              . Choosing it clears the agent&apos;s own voice.
            </span>
          </span>
        </label>
      </RadioGroup>
    </div>
  );
}
