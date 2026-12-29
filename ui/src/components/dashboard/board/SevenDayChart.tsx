import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import type { BoardDayBarModel } from "./board-model";

export function SevenDayChart({ days, isActive }: { days: readonly BoardDayBarModel[]; isActive: boolean }) {
  const today = days[days.length - 1];
  const todayDone = today?.completed ?? null;
  const todayMoves = today?.moves ?? null;
  const prevRef = useRef<{ done: number | null; moves: number | null } | null>(null);
  const [bump, setBump] = useState<"none" | "done" | "moves">("none");

  useEffect(() => {
    if (!isActive || document.hidden) {
      setBump("none");
      if (todayDone !== null || todayMoves !== null) prevRef.current = { done: todayDone, moves: todayMoves };
      return;
    }
    const prev = prevRef.current;
    prevRef.current = { done: todayDone, moves: todayMoves };
    if (!prev || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const next =
      typeof todayDone === "number" && typeof prev.done === "number" && todayDone > prev.done
        ? ("done" as const)
        : typeof todayMoves === "number" && typeof prev.moves === "number" && todayMoves > prev.moves
          ? ("moves" as const)
          : null;
    if (!next) return;
    setBump(next);
    const id = window.setTimeout(() => setBump("none"), next === "done" ? 750 : 650);
    return () => window.clearTimeout(id);
  }, [todayDone, todayMoves, isActive]);

  const maxTotal = Math.max(1, ...days.map((d) => (d.moves ?? 0) + (d.completed ?? 0)));

  return (
    <div className="kb-panel-usage flex min-w-0 max-w-[420px] flex-[1_1_280px] flex-col gap-[5px] rounded-[13px] bg-card px-3 pb-2 pt-[7px] shadow-surface" data-board-usage-panel="">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-[11.5px] font-semibold leading-[14px] text-foreground">Last 7 days</h2>
        <div className="inline-flex items-center gap-2.5 text-[11px] leading-[14px] text-muted-foreground" aria-label="Chart legend">
          <span className="inline-flex items-center gap-1"><span className="h-[7px] w-[7px] rounded-[2.5px] bg-[hsl(var(--status-running)/0.72)]" aria-hidden="true" />Moves</span>
          <span className="inline-flex items-center gap-1"><span className="h-[7px] w-[7px] rounded-[2.5px] bg-[hsl(var(--status-done))]" aria-hidden="true" />Completed</span>
        </div>
      </div>
      <div className="grid min-h-[44px] flex-1 grid-cols-7 items-stretch gap-1.5">
        {days.map((day) => {
          const isNull = day.moves === null && day.completed === null;
          const moves = day.moves ?? 0;
          const done = day.completed ?? 0;
          const total = moves + done;
          const tip = isNull ? `${day.key} before journal history` : `${day.label} (${day.key}): ${moves} moves, ${done} completed${day.partial ? " (partial day)" : ""}`;
          return (
            <div
              key={day.key}
              className={cn("kb-bar-col relative flex min-h-[44px] flex-col items-center justify-end gap-[3px]", day.isToday && "is-today", day.isToday && bump === "done" && "is-done-bump", day.isToday && bump === "moves" && "is-move-bump")}
              title={tip}
              aria-label={tip}
            >
              <div className={cn("relative min-h-[29px] w-full max-w-[24px] flex-1 rounded-[4px]", isNull && "bg-[var(--kb-chip-bg)] opacity-50")}>
                {!isNull && total > 0 ? (
                  <div className="absolute inset-0 flex flex-col items-stretch justify-end gap-[1.5px]">
                    {moves > 0 ? (
                      <div className={cn("kb-bar-seg kb-bar-moves min-h-[3px] w-full rounded-[3.5px_3.5px_2px_2px] transition-[height,box-shadow] duration-500", day.isToday ? "bg-[hsl(var(--status-running)/0.85)]" : "bg-[hsl(var(--status-running)/0.65)]")} style={{ height: `${Math.max(10, Math.round((moves / maxTotal) * 100))}%` }} />
                    ) : null}
                    {done > 0 ? (
                      <div className="kb-bar-seg kb-bar-done min-h-[3px] w-full rounded-[2px_2px_3.5px_3.5px] bg-[hsl(var(--status-done))] transition-[height,box-shadow] duration-500" style={{ height: `${Math.max(10, Math.round((done / maxTotal) * 100))}%` }} />
                    ) : null}
                  </div>
                ) : null}
              </div>
              <span className={cn("whitespace-nowrap text-[10px] leading-[12px] tabular-nums", day.isToday ? "font-semibold text-foreground" : "text-muted-foreground")}>{day.label}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
