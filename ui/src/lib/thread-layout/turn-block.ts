/** A turn drawn from the rows it gathered: its pieces, its one footer, its tally, and what each row draws. */
import type { RowClass } from "./classify-row";
import { sumTurnFooter } from "./turn-footer";
import type { LayoutRow, RowPlan, TeamTally, ThreadBlock, TurnFooter, TurnPiece } from "./types";

export type DraftPiece = { row: LayoutRow; cls: RowClass };

export type TurnBlock = Extract<ThreadBlock, { kind: "turn" }>;

function pieceOf({ row, cls }: DraftPiece): TurnPiece {
  if (cls.kind === "team") return { kind: "team", rowId: row.id };
  if (cls.kind === "quiet") return { kind: "quiet", rowId: row.id };
  return { kind: cls.kind === "reply" && cls.hasBody && !cls.teammateStep ? "body" : "steps", rowId: row.id };
}

/** The messages between agents in a turn, or null for a turn that holds none (the agent's own steps are no exchange). */
function tallyOf(
  id: string,
  pieces: readonly DraftPiece[],
  ownAgentId: string | null | undefined,
  open: boolean,
): TeamTally | null {
  const cards = pieces.filter((piece) => piece.cls.kind === "team");
  if (cards.length === 0) return null;
  const agents: string[] = [];
  const names: string[] = [];
  for (const { cls } of pieces) {
    if (cls.kind === "team") {
      agents.push(...cls.agentIds);
      // An agent from outside speaks to the chat's own agent.
      if (cls.names.length > 0) {
        names.push(...cls.names);
        if (ownAgentId) agents.push(ownAgentId);
      }
    } else if (cls.kind === "reply" && cls.teammateStep && ownAgentId) {
      agents.push(ownAgentId);
    }
  }
  const unique = [...new Set(agents)];
  return {
    turnId: id,
    count: cards.length,
    agentIds: ownAgentId && unique.includes(ownAgentId) ? [ownAgentId, ...unique.filter((a) => a !== ownAgentId)] : unique,
    names: [...new Set(names)],
    open,
    lineRowId: cards[0].row.id,
  };
}

/**
 * The turn's block and what each of its rows draws.
 *
 * The footer is drawn by the last reply with something to read; a turn with none has its last reply draw it alone.
 * A reply with nothing to read is folded into the footer, unless it is the reply being produced now: its progress line
 * is what the operator watches. A message between agents draws as its card once the turn is open, and a closed turn
 * holds them behind its tally: a chip beside the footer, or, where the turn has no footer to hold one, a line before
 * its first message.
 */
export function drawTurn(
  draft: readonly DraftPiece[],
  authorId: string,
  ownAgentId: string | null | undefined,
  { open, namesNeeded }: { open: boolean; namesNeeded: boolean },
): { block: TurnBlock; plans: Map<string, RowPlan> } {
  const id = draft[0].row.id;
  const pieces = draft.map(pieceOf);
  const replies = draft.filter((piece) => piece.cls.kind === "reply").map((piece) => piece.row);
  const kindOf = (rowId: string) => pieces.find((piece) => piece.rowId === rowId)?.kind;
  const bearer = [...replies].reverse().find((row) => kindOf(row.id) === "body") ?? replies[replies.length - 1];
  const footer: TurnFooter | null = bearer ? sumTurnFooter(replies, bearer.id) : null;
  const team = tallyOf(id, draft, ownAgentId, open);
  const merged = replies.length > 1;
  // The chip stands beside the footer's row, which has no footer to stand beside while the reply is only starting (its
  // progress line is all there is, `AssistantMessage`'s `starting` branch): the line in the flow stands for the
  // messages until it has words, and the chip, then, with its footer.
  const starting = bearer !== undefined && bearer.isRunning === true && kindOf(bearer.id) === "steps";
  const chipRowId = bearer && !starting ? bearer.id : undefined;
  // The chat's own agent is plain; a failed attempt is its too.
  const plain = authorId === `agent:${ownAgentId ?? ""}` || authorId.startsWith("failed:");
  const showName = namesNeeded || !plain;

  const plans = new Map<string, RowPlan>();
  for (const { row, cls } of draft) {
    let plan: RowPlan;
    if (cls.kind === "reply") {
      const bears = row.id === bearer?.id;
      const footerKind = bears ? (merged ? "turn" : "own") : "none";
      const drawn = kindOf(row.id) === "body" || bears || row.isRunning === true;
      plan = {
        draw: drawn ? "row" : "none",
        footer: footerKind,
        ...(bears && merged && footer ? { turn: footer } : {}),
        ...(row.id === chipRowId && team ? { chip: team } : {}),
        ...(showName ? {} : { showName: false as const }),
      };
    } else {
      // A message between agents, or a row drawn as nothing, sits behind the tally while the turn is closed.
      plan = { draw: team && !open ? "none" : "row", footer: "none", ...(team && open ? { reveal: true as const } : {}) };
      if (team && !chipRowId && row.id === team.lineRowId) plan = { ...plan, line: team };
    }
    plans.set(row.id, plan);
  }
  return { block: { kind: "turn", id, authorId, showName, pieces, footer, team }, plans };
}
