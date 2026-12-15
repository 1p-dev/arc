/** A turn drawn from the rows it gathered: its pieces, its footers, and what each of its replies draws. */
import type { RowClass } from "./classify-row";
import type { Slot } from "./turn-footer-owners";
import { sumTurnFooter } from "./turn-footer";
import type { LayoutRow, RowPlan, ThreadBlock, TurnFooter, TurnPiece, TurnReminder } from "./types";

export type DraftPiece = { row: LayoutRow; cls: RowClass };

export type TurnBlock = Extract<ThreadBlock, { kind: "turn" }>;

/** What a row is to the footers (`turn-footer-owners.ts`): a reply's by what it has to read, anything not a reply drawn. */
export function slotOf({ row, cls }: DraftPiece, foldTeam = true): Slot {
  if (cls.kind === "team") return foldTeam ? "team" : "break";
  if (cls.kind === "quiet") return "quiet";
  if (cls.kind !== "reply") return "break";
  if (cls.hasBody && !cls.teammateStep) return "body";
  return row.isRunning === true ? "starting" : "silent";
}

function pieceOf(piece: DraftPiece, slot: Slot): TurnPiece {
  const rowId = piece.row.id;
  if (slot === "team") return { kind: "team", rowId };
  if (slot === "quiet") return { kind: "quiet", rowId };
  return { kind: slot === "body" ? "body" : "steps", rowId };
}

/**
 * The turn's block and what each of its replies draws, by the footers the thread's replies draw (`owners`,
 * `turn-footer-owners.ts`, laid out over the whole thread, since a fold crosses the messages between agents that end a
 * turn): a reply with something to read draws its own footer; a reply with nothing to read gives up its row, and its
 * steps and usage go into a footer beside it, or, where there is none to join, into one row shared with the replies like
 * it next to it. While a reply is running it draws its progress line in the footer's place. A row drawn as nothing draws
 * nothing. The messages between agents are the thread's to lay out (`team-runs.ts`): where they arrived, not by turn.
 */
export function drawTurn(
  draft: readonly DraftPiece[],
  authorId: string,
  ownAgentId: string | null | undefined,
  hideOwnNames: boolean,
  owners: ReadonlyMap<string, readonly LayoutRow[]>,
  remindersByOwner?: ReadonlyMap<string, readonly TurnReminder[]>,
): { block: TurnBlock; plans: Map<string, RowPlan> } {
  const slots = draft.map((piece) => slotOf(piece));
  const pieces = draft.map((piece, index) => pieceOf(piece, slots[index]));
  // The footers this turn's replies draw, whichever turn the replies folded into them came from.
  const footers: TurnFooter[] = draft.flatMap(({ row }, index) => {
    const rows = owners.get(row.id);
    return rows ? [sumTurnFooter(rows, row.id, { bare: slots[index] !== "body", reminders: remindersByOwner?.get(row.id) })] : [];
  });
  const footerOf = new Map(footers.map((footer) => [footer.rowId, footer]));
  // The chat's own agent is plain; a failed attempt is its too.
  const plain = authorId === `agent:${ownAgentId ?? ""}` || authorId.startsWith("failed:");
  const showName = !hideOwnNames || !plain;

  const plans = new Map<string, RowPlan>();
  draft.forEach(({ row }, index) => {
    const slot = slots[index];
    if (slot === "team") return;
    if (slot === "quiet") {
      plans.set(row.id, { draw: "none", footer: "none" });
      return;
    }
    const carried = owners.get(row.id);
    const folded = carried !== undefined && carried.length > 1;
    const footer = footerOf.get(row.id);
    const singleReminders = !folded && footer?.reminders && footer.reminders.length > 0 ? footer.reminders : undefined;
    if (carried && !folded && !singleReminders && showName) return;
    plans.set(row.id, {
      draw: carried ? "row" : "none",
      footer: carried ? (folded ? "turn" : "own") : "none",
      ...(folded ? { turn: footer } : {}),
      ...(singleReminders ? { reminders: singleReminders } : {}),
      ...(carried && !showName ? { showName: false as const } : {}),
    });
  });
  return { block: { kind: "turn", id: draft[0].row.id, authorId, showName, pieces, footers }, plans };
}
