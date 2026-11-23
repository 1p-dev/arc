import type { TeamChatDisplayMode } from "@/lib/team-chat-display";

/**
 * What a mode is: one row of this table, read by the layout and by the components, never a branch of its own.
 *
 * - `aggregate`: a turn's replies share one footer, and a reply with nothing to read is not drawn as a row.
 * - `teamPieces`: a message between agents draws as its card (`card`), or is folded behind what stands for it (`fold`).
 * - `tally`: what stands for the folded messages in the flow: a quiet `line` naming the agents, a small `marker`, or
 *   nothing.
 */
export type ModeRule = {
  aggregate: boolean;
  teamPieces: "card" | "fold";
  tally: "none" | "line" | "marker";
};

export const MODE_RULES: Record<TeamChatDisplayMode, ModeRule> = {
  show: { aggregate: false, teamPieces: "card", tally: "none" },
  compact: { aggregate: true, teamPieces: "fold", tally: "line" },
  hide: { aggregate: true, teamPieces: "fold", tally: "marker" },
};
