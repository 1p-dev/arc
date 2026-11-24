/**
 * What the layout says about each row, kept where a row can subscribe to its own entry. The thread's rows are
 * memoised and must not re-render on a streamed chunk that changes nothing about them: the layout is worked out again
 * for every chunk, and only a row whose own entry changed is told.
 */
import { useSyncExternalStore } from "react";
import type { ProgressEntry } from "@/lib/progress-entries";
import type { AssistantUsageBuckets } from "@/lib/message-converter";
import { SHOW_PLAN, type LayoutRow, type RowPlan } from "@/lib/thread-layout";

/** One reply of a turn, for the turn footer's log: its settled steps, its time and its usage. */
export type TurnPieceLog = {
  rowId: string;
  at: LayoutRow["createdAt"];
  usage?: AssistantUsageBuckets;
  entries: readonly ProgressEntry[];
};

export type RowView = RowPlan & {
  /** For the row that draws a turn's footer: every reply's log, in order. */
  logs?: readonly TurnPieceLog[];
};

export const SHOW_VIEW: RowView = SHOW_PLAN;

function sameView(a: RowView, b: RowView): boolean {
  const { logs: aLogs, ...aPlan } = a;
  const { logs: bLogs, ...bPlan } = b;
  if (JSON.stringify(aPlan) !== JSON.stringify(bPlan)) return false;
  if ((aLogs?.length ?? 0) !== (bLogs?.length ?? 0)) return false;
  return (aLogs ?? []).every((log, index) => {
    const other = bLogs![index];
    return log.rowId === other.rowId && log.entries === other.entries && JSON.stringify(log.usage) === JSON.stringify(other.usage);
  });
}

export class RowViewStore {
  private views: ReadonlyMap<string, RowView> = new Map();
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  get = (rowId: string): RowView => this.views.get(rowId) ?? SHOW_VIEW;

  /** Takes the next views, keeping each row's previous object where nothing about it changed. */
  replace(next: ReadonlyMap<string, RowView>) {
    let changed = next.size !== this.views.size;
    const kept = new Map<string, RowView>();
    for (const [rowId, view] of next) {
      const before = this.views.get(rowId);
      if (before && sameView(before, view)) {
        kept.set(rowId, before);
      } else {
        kept.set(rowId, view);
        changed = true;
      }
    }
    this.views = kept;
    if (changed) for (const listener of [...this.listeners]) listener();
  }
}

export function useRowView(store: RowViewStore, rowId: string): RowView {
  return useSyncExternalStore(store.subscribe, () => store.get(rowId));
}
