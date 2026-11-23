// The chip for a turn's messages between agents, in compact and hide (lib/thread-layout). It stands in the avatar
// gutter, level with the turn's footer, out of the flow so it adds no height; where there is no gutter (a phone, the
// narrow chat beside the tabs) it is the last small item of the footer row before the actions menu. Its count is all
// it shows: the agents' names are in its hover title and its label. A tap opens the turn's messages in place.
import { MessagesSquare } from "lucide-react";
import { cn } from "@/lib/utils";
import { MODE_RULES, type TeamTally } from "@/lib/thread-layout";
import { useTeamChatRuns } from "./TeamChatRuns";
import { messagesLabel, namesLabel, runControlLabel, useRunNames } from "./team-chat-labels";

export type TeamChatChipPlacement = "gutter" | "inline";

export function TeamChatChip({ tally, placement }: { tally: TeamTally; placement: TeamChatChipPlacement }) {
  const { mode, toggle } = useTeamChatRuns();
  const names = namesLabel(useRunNames(tally));
  const count = messagesLabel(tally.count);
  // Hide keeps the chip, muted: an answer never comes from nowhere, and no more is said.
  const quiet = MODE_RULES[mode].quietTally;
  const chip = (
    <button
      type="button"
      onClick={() => toggle(tally.turnId)}
      aria-expanded={tally.open}
      aria-label={runControlLabel(mode, tally.open, names, count)}
      title={`${names} · ${count}`}
      data-team-chat-run={quiet ? "hide" : "compact"}
      data-team-chat-chip={placement}
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-1.5 text-xs tabular-nums transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary aria-expanded:text-foreground",
        quiet ? "text-muted-foreground/70" : "text-muted-foreground",
      )}
    >
      <MessagesSquare className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{tally.count}</span>
    </button>
  );
  if (placement === "inline") return chip;
  // The avatar column is 32 px wide, 44 px with its gap; the chip is wider than the column and stands centred in it.
  return (
    <span data-team-chat-chip-slot className="absolute -left-11 top-0 z-10 flex h-full w-8 items-center justify-center">
      {chip}
    </span>
  );
}
