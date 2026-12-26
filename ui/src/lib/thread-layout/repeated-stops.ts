/**
 * Which of the operator's own Stop notices a later one has overtaken. Of several with nothing drawn between them the
 * thread draws the latest: each says the same thing, and the last says when it ended (Frank, 24 Dec 2026, on four
 * boxes side by side, one for every Stop that had started the next waiting message).
 *
 * Decided here and not in the converter, which joins a restart's notices (`interrupted-turn-rows.ts`): what stood
 * between his four stops were messages between agents, folded away on his screen, and only the layout knows what is
 * folded and what the operator has opened. Any other notice, a restart's included, tells something else and is drawn,
 * so it keeps the stops on either side of it apart.
 */
import { isOperatorStop } from "@/lib/abort-notice";
import { drawsNotice, textOf, timelineEntriesOf, type RowClass } from "./classify-row";
import { SHOW_PLAN } from "./show-plan";
import type { LayoutRow, RowPlan } from "./types";

type Notice = { id?: unknown; content?: unknown; custom?: { system?: unknown } };

function wordsOf(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map(textOf).join("") : "";
}

/** The notice's id when it is the operator's own Stop. */
function stopIdOf(notice: Notice): string | null {
  const system = notice.custom?.system as { type?: unknown; data?: Record<string, unknown> } | undefined;
  if (typeof notice.id !== "string" || typeof system?.type !== "string") return null;
  return isOperatorStop({ type: system.type, data: system.data }, wordsOf(notice.content)) ? notice.id : null;
}

/** Whether the row puts something between the notices above and below it: itself, or the line that stands for its run. */
function standsBetween(cls: RowClass, plan: RowPlan | undefined): boolean {
  return cls.kind !== "quiet" && (plan === undefined || plan.draw === "row" || plan.line !== undefined);
}

/** The plans with the overtaken notices named on the rows that carry them. Every other part of a plan must be settled. */
export function withOvertakenStops(
  plans: ReadonlyMap<string, RowPlan>,
  rows: readonly LayoutRow[],
  classes: readonly RowClass[],
): ReadonlyMap<string, RowPlan> {
  const overtaken = new Map<string, string[]>();
  /** The last stop drawn, while nothing has been drawn after it. */
  let latest: { rowId: string; noticeId: string } | null = null;
  const passNotice = (rowId: string, notice: Notice) => {
    if (!drawsNotice(notice)) return;
    const noticeId = stopIdOf(notice);
    if (noticeId !== null && latest) overtaken.set(latest.rowId, [...(overtaken.get(latest.rowId) ?? []), latest.noticeId]);
    latest = noticeId === null ? null : { rowId, noticeId };
  };
  rows.forEach((row, index) => {
    for (const entry of timelineEntriesOf(row, "before")) passNotice(row.id, entry as Notice);
    // A notice with no row above it to hang on is a row of its own.
    if (row.role === "system") passNotice(row.id, { id: row.id, content: row.content, custom: row.metadata?.custom });
    else if (standsBetween(classes[index], plans.get(row.id))) latest = null;
    for (const entry of timelineEntriesOf(row, "after")) passNotice(row.id, entry as Notice);
  });
  if (overtaken.size === 0) return plans;
  const next = new Map(plans);
  for (const [rowId, overtakenNotices] of overtaken) next.set(rowId, { ...(plans.get(rowId) ?? SHOW_PLAN), overtakenNotices });
  return next;
}
