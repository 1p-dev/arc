// The chip for a run of messages between agents, in compact and hide (lib/thread-layout/team-runs.ts). It stands at
// the left of the footer row just above the messages it opens, a reply's or the operator's own, out of the flow so
// it adds no height, and centred on that row's own box so it shares the row's centre line. Its count is all it shows:
// the agents' names are in its hover title and its label. A tap opens the run's messages just below it.
import { MessagesSquare } from "lucide-react";
import { cn } from "@/lib/utils";
import { MODE_RULES, type TeamTally } from "@/lib/thread-layout";
import { useTeamChatRuns } from "./TeamChatRuns";
import { messagesLabel, namesLabel, runControlLabel, useRunNames } from "./team-chat-labels";

/**
 * - `gutter`: in the avatar column beside the row, where the thread has one (outboard avatars, not the narrow chat).
 * - `inline`: the first item of a footer row that starts at the column's left edge (a reply's, with no gutter).
 * - `edge`: at the column's left edge, on the line of a footer row that stands on the right (the operator's, with no gutter).
 *
 * `gutter` and `edge` are placed against the footer row's own box, which must be `relative` and the column's full width.
 */
export type TeamChatChipPlacement = "gutter" | "inline" | "edge";

export function TeamChatChip({ tally, placement }: { tally: TeamTally; placement: TeamChatChipPlacement }) {
  const { mode, toggle } = useTeamChatRuns();
  const names = namesLabel(useRunNames(tally));
  const count = messagesLabel(tally.count);
  // Hide keeps the chip, muted: an answer never comes from nowhere, and no more is said.
  const quiet = MODE_RULES[mode].quietTally;
  const chip = (
    <button
      type="button"
      onClick={() => toggle(tally.runId)}
      aria-expanded={tally.open}
      aria-label={runControlLabel(mode, tally.open, names, count)}
      title={`${names} · ${count}`}
      data-team-chat-run={quiet ? "hide" : "compact"}
      data-team-chat-chip={placement}
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-1.5 text-xs tabular-nums transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary aria-expanded:text-foreground",
        quiet ? "text-muted-foreground/70" : "text-muted-foreground",
        placement === "inline" && "-ml-1.5",
      )}
    >
      <MessagesSquare className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{tally.count}</span>
    </button>
  );
  if (placement === "inline") return chip;
  // The avatar column is 32 px wide, 44 px with its gap; the chip is wider than the column and stands centred in it.
  // Both slots are the footer row's full height, so the chip's centre is the row's.
  return (
    <span
      data-team-chat-chip-slot={placement}
      className={cn(
        "absolute top-0 z-10 flex h-full items-center",
        placement === "gutter" ? "-left-11 w-8 justify-center" : "left-0 -ml-1.5",
      )}
    >
      {chip}
    </span>
  );
}
