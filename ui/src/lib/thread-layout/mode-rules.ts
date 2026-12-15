import type { TeamChatDisplayMode } from "@/lib/team-chat-display";

/**
 * What a mode is: one row of this table, read by the layout and by the components, never a branch of its own.
 *
 * - `aggregate`: a reply with nothing to read gives up its footer row and folds into a footer beside it, and replies with
 *   nothing to read that have none to join share one row (`turn-footer-owners.ts`); each reply with something to read keeps
 *   its own footer. Off, every reply is drawn on its own with its own footer, as the thread always did.
 * - `teamPieces`: a message between agents draws as its card (`card`), or is folded behind what stands for it (`fold`).
 * - `tally`: what stands for each run of folded messages (`team-runs.ts`): a `chip` at the left of the footer row just
 *   above the run, a reply's or the operator's own, or nothing. Where no footer row stands above the run, a line
 *   (compact) or a marker (hide) in the flow instead (`quietTally`).
 * - `quietTally`: the chip, line or marker is muted: the count is there so an answer never comes from nowhere, and no
 *   more.
 * - `hideObviousNames`: no name over the operator's own words or the chat's own agent's replies, whoever else takes
 *   part (`names.ts`); only other participants' names show, on their own messages.
 * - `mergeSender`: the operator's own messages that follow each other, with nothing drawn between, read as one: the
 *   avatar on the first, the footer on the last, a tighter gap (`build-thread-layout.ts`). An agent's replies
 *   keep a footer each (`aggregate`).
 */
export type ModeRule = {
  aggregate: boolean;
  teamPieces: "card" | "fold";
  tally: "none" | "chip";
  quietTally: boolean;
  hideObviousNames: boolean;
  mergeSender: boolean;
};

export const MODE_RULES: Record<TeamChatDisplayMode, ModeRule> = {
  show: { aggregate: true, teamPieces: "card", tally: "none", quietTally: false, hideObviousNames: false, mergeSender: false },
  compact: { aggregate: true, teamPieces: "fold", tally: "chip", quietTally: false, hideObviousNames: true, mergeSender: true },
  hide: { aggregate: true, teamPieces: "fold", tally: "chip", quietTally: true, hideObviousNames: true, mergeSender: true },
};
