import { MessageSquare } from "lucide-react";

import { SECTION_LIST_CLASS, SectionCount } from "@/components/SectionHeader";
import { VoiceSection } from "@/components/voice/VoiceSection";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export type TranscriptEntry = {
  source: "user" | "bot";
  text: string;
  final: boolean;
};

/**
 * The harness's Transcript section. The entries are rows on one surface with
 * a hairline between them, never a tinted box each inside a tinted panel, and
 * the page scrolls them rather than a region of their own. What the bot is
 * saying right now is a plain line above them, not another box.
 */
export function VoiceTranscript({
  entries,
  currentUtterance,
}: {
  entries: readonly TranscriptEntry[];
  currentUtterance: string;
}) {
  return (
    <VoiceSection
      testId="voice-transcript"
      title="Transcript"
      count={<SectionCount value={entries.length} label={entries.length === 1 ? "message" : "messages"} />}
      description="Best-effort transcript events from the voice pipeline."
    >
      {currentUtterance ? (
        <p data-testid="voice-current-utterance" className="text-sm text-foreground">
          <span className="mr-2 text-xs font-semibold uppercase tracking-[0.12em] text-muted-foreground">Speaking</span>
          {currentUtterance}
        </p>
      ) : null}
      {entries.length === 0 ? (
        <div className="flex flex-col items-center py-10 text-center">
          <MessageSquare aria-hidden className="mb-3 h-6 w-6 text-muted-foreground" strokeWidth={1.75} />
          <p className="text-sm font-medium text-foreground">No transcript yet</p>
          <p className="mt-1 max-w-sm text-xs text-muted-foreground">
            Start a call and any speech detected by the voice pipeline will stream here.
          </p>
        </div>
      ) : (
        <ul data-testid="voice-transcript-list" className={SECTION_LIST_CLASS}>
          {entries.map((entry, index) => (
            <li
              key={`${entry.source}-${index}-${entry.text}`}
              data-transcript-entry
              data-source={entry.source}
              className="px-4 py-3 text-sm"
            >
              <div className="mb-1 flex items-center gap-2 text-xs uppercase tracking-[0.12em]">
                <span className={cn(entry.source === "bot" ? "font-semibold text-foreground" : "text-muted-foreground")}>
                  {entry.source}
                </span>
                {!entry.final ? <Badge variant="outline">partial</Badge> : null}
              </div>
              <div className="whitespace-pre-wrap text-foreground">{entry.text}</div>
            </li>
          ))}
        </ul>
      )}
    </VoiceSection>
  );
}
