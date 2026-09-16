import { FoldVertical } from "lucide-react";
import type { CompactionEpisode } from "@/lib/compaction-episode";

/**
 * ONE component for a whole compaction episode.
 *
 * It covers the request (who asked, when), the work in progress, and the
 * outcome. The three loose chips it replaces -- a "Compaction requested" pill
 * matched off the text of a `/compact` message, a floating live banner and a
 * separate durable-entry pill -- each owned one moment of the episode, none
 * agreed with the others, and none survived a reload.
 *
 * It must NOT remount between phases. The animation the operator is designing
 * mounts a canvas once and tears it down only when the episode reaches a final
 * phase, so the rendered node is keyed on the request entry's durable id (which
 * is stable across reloads, across clients and across the phase transitions)
 * and its body changes from `phase` alone. The converter's episode fold is what
 * guarantees that: it keeps the episode's FIRST entry and folds the later
 * states onto it, so the identity never moves.
 *
 * `data-compaction-episode` and `data-phase` on the root are the seam for the
 * visual design: the body below is a placeholder and is expected to be
 * replaced wholesale.
 */
export function CompactionEpisodeCard({ episode }: { episode: CompactionEpisode }) {
  const running = episode.phase === "compacting";
  return (
    <div
      data-compaction-episode={episode.id}
      data-phase={episode.phase}
      {...(episode.requestSource ? { "data-request-source": episode.requestSource } : {})}
      role="status"
      aria-live="polite"
      className="my-2 flex w-full items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2"
    >
      <FoldVertical
        aria-hidden="true"
        className={`h-4 w-4 shrink-0 text-muted-foreground ${running ? "animate-pulse" : ""}`}
      />
      <span className="min-w-0 flex-1 text-sm text-muted-foreground">
        {compactionEpisodeLabel(episode)}
      </span>
      {running ? (
        <span className="flex items-center gap-1" aria-hidden="true">
          <span className="block h-1 w-1 rounded-full bg-muted-foreground/60 animate-thinking-1" />
          <span className="block h-1 w-1 rounded-full bg-muted-foreground/60 animate-thinking-2" />
          <span className="block h-1 w-1 rounded-full bg-muted-foreground/60 animate-thinking-3" />
        </span>
      ) : null}
    </div>
  );
}

/** Placeholder copy. The visual design owns the final wording per phase. */
function compactionEpisodeLabel(episode: CompactionEpisode): string {
  switch (episode.phase) {
    case "compacting":
      return "Compacting. Please wait.";
    case "completed":
      return "Conversation compacted.";
    case "failed":
      return "Compaction failed.";
    case "cancelled":
      return "Compaction cancelled.";
    case "skipped":
      return "Compaction was not needed.";
  }
}
