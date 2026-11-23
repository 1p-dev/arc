import type { TeamChatDisplayMode } from "@/lib/team-chat-display";

/**
 * What a mode is: one row of this table, read by the layout and by the components, never a branch of its own.
 *
 * - `aggregate`: a turn's replies share one footer, and a reply with nothing to read is not drawn as a row.
 * - `teamPieces`: a message between agents draws as its card (`card`), or is folded behind what stands for it (`fold`).
 * - `tally`: what stands for the folded messages: a `chip` in the avatar gutter beside the turn's footer, or nothing. A
 *   turn with no footer to hold one has a line (compact) or a marker (hide) in the flow instead (`quietTally`).
 * - `quietTally`: the chip, line or marker is muted: the count is there so an answer never comes from nowhere, and no
 *   more.
 * - `hideObviousNames`: no name over the operator's own words or the chat's own agent's replies while nobody else
 *   takes part in the thread (`names.ts`).
 */
export type ModeRule = {
  aggregate: boolean;
  teamPieces: "card" | "fold";
  tally: "none" | "chip";
  quietTally: boolean;
  hideObviousNames: boolean;
};

export const MODE_RULES: Record<TeamChatDisplayMode, ModeRule> = {
  show: { aggregate: false, teamPieces: "card", tally: "none", quietTally: false, hideObviousNames: false },
  compact: { aggregate: true, teamPieces: "fold", tally: "chip", quietTally: false, hideObviousNames: true },
  hide: { aggregate: true, teamPieces: "fold", tally: "chip", quietTally: true, hideObviousNames: true },
};
