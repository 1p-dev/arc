/**
 * What the compaction card says, per lifecycle state: which of its three
 * presentations a state shows, the short label, and the saved-token figure.
 *
 * The card (`components/chat/CompactionEpisodeCard.tsx`) draws the ribbon with
 * CSS alone (`.compaction-ribbon` in `index.css`). Until 2026-11-12 a canvas
 * engine lived here, painted every frame from `requestAnimationFrame` with a
 * shadow blur per bar, and wrote a range control's value on each tick. It ran
 * on the main thread, so the sweep stalled and then jumped whenever the page
 * was busy; the ribbon now moves by `transform` on the compositor.
 */

import { formatTokenCount } from "@/components/assistant-ui/thread/utils";
import type { CompactionEpisode, CompactionStatusState } from "./compaction-episode";
import { readNeedless } from "./compaction-needless";

/** The three presentation states of the card. Names from the design, not from the runtime. */
export type CompactionBarState = "requested" | "working" | "result";

/**
 * `requested` is the card with its ribbon dimmed; `running` is the same card
 * at full brightness; every final state is the card without a ribbon, and a
 * completed one is the result pill.
 */
export function compactionBarState(state: CompactionStatusState): CompactionBarState {
  if (state === "requested") return "requested";
  if (state === "running") return "working";
  return "result";
}

/**
 * The stages the card draws a label for, in the order of the lifecycle. A
 * completed compaction is the result pill, which has no label of this kind.
 */
export const COMPACTION_CARD_STAGES = [
  "requested",
  "running",
  "cancelled",
  "failed",
  "skipped",
] as const satisfies readonly CompactionStatusState[];

/**
 * Whether a skipped compaction was a refusal and not a need that was not there. The runtime marks what it writes
 * (`needless: true` for a skip that needed nothing compacted, `needless: false` for one that could not reduce the thread),
 * and the mark is read first, whichever way it says. An entry that carries none, from before the runtime marked them, is
 * told by its reason with the runtime's own rule (`lib/compaction-needless.ts`): a refusal is any reason that is not one
 * of its needless ones.
 */
export function isRefusedSkip(episode: Pick<CompactionEpisode, "needless" | "reason">): boolean {
  return !readNeedless(episode.needless, episode.reason);
}

export function compactionBarTitle(episode: Pick<CompactionEpisode, "state"> & Partial<Pick<CompactionEpisode, "needless" | "reason">>): string {
  switch (episode.state) {
    case "requested":
      return "Compaction requested";
    case "running":
      return "Compacting";
    case "completed":
      return "Context compacted";
    case "cancelled":
      return "Compaction stopped";
    case "failed":
      return "Compaction failed";
    case "skipped":
      return isRefusedSkip(episode) ? "Compaction not possible" : "Compaction not needed";
  }
}

/** The real figure off the completed entry, in the divider's own wording. */
export function compactionSavingsLabel(
  episode: Pick<CompactionEpisode, "state" | "completion">,
): string | undefined {
  const reduction = episode.completion?.reduction;
  if (episode.state !== "completed" || !reduction) return undefined;
  return `~${formatTokenCount(reduction.savingsTokens)} tokens saved`;
}

const exactTokenFormatter = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 });

export function compactionBarTooltip(
  episode: Pick<CompactionEpisode, "state" | "completion">,
): string | undefined {
  if (episode.state !== "completed") return undefined;
  const reduction = episode.completion?.reduction;
  return reduction
    ? `Older context was compacted here; approximately ${exactTokenFormatter.format(reduction.savingsTokens)} tokens saved`
    : "Conversation history was compacted here";
}
