/** One log for a whole turn: every reply's steps in order, each reply's first step marked so the log can rule a line there. */
import type { ProgressEntry } from "@/lib/progress-entries";
import type { TurnPieceLog } from "@/components/chat/thread-layout-store";

export type TurnLog = {
  entries: ProgressEntry[];
  /** The reply whose steps start at the entry with this id, when the turn's log holds more than one reply's. */
  starts: ReadonlyMap<string, TurnPieceLog>;
};

/**
 * `selfEntries` stand in for the reply that draws the footer: they are live while it runs, where the others have
 * settled. Entry ids are made unique across replies, since each reply numbers its own.
 */
export function joinTurnLog(logs: readonly TurnPieceLog[], selfId: string, selfEntries: readonly ProgressEntry[]): TurnLog {
  const pieces = logs
    .map((log) => (log.rowId === selfId ? { ...log, entries: selfEntries } : log))
    .filter((log) => log.entries.length > 0);
  const entries: ProgressEntry[] = [];
  const starts = new Map<string, TurnPieceLog>();
  for (const piece of pieces) {
    piece.entries.forEach((entry, index) => {
      const id = `${piece.rowId}:${entry.id}`;
      entries.push({ ...entry, id });
      if (index === 0 && pieces.length > 1) starts.set(id, piece);
    });
  }
  return { entries, starts };
}
