import { Link } from "react-router-dom";
import { cn } from "@/lib/utils";
import { BoardAvatar } from "./BoardAvatar";
import type { BoardCardModel } from "./board-model";

const MAX_SEGMENTS = 12;

function StepSegments({ done, total, column }: { done: number; total: number; column: BoardCardModel["column"] }) {
  const count = Math.min(total, MAX_SEGMENTS);
  const filled = total <= MAX_SEGMENTS ? done : Math.round((done / total) * count);
  const fillBg =
    column === "checking" ? "bg-[hsl(var(--status-warn))]" : column === "next" ? "bg-[hsl(var(--status-idle))]" : "bg-[hsl(var(--status-running))]";
  return (
    <div className="flex w-full gap-[3px]" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <span key={i} className={cn("kb-prog-seg h-[3.5px] flex-1 rounded-full [corner-shape:round] transition-colors duration-300", i < filled ? fillBg : "bg-[var(--kb-seg-empty)]")} />
      ))}
    </div>
  );
}

export function BoardCard({
  card,
  lit,
  dimmed,
  hitTone,
  cardRef,
}: {
  card: BoardCardModel;
  lit: boolean;
  dimmed: boolean;
  hitTone: "none" | "move" | "done";
  cardRef?: (el: HTMLElement | null) => void;
}) {
  const isDone = card.column === "done";
  const hasSteps = !isDone && card.steps !== undefined && card.steps.total > 0;
  const cls = cn(
    "kb-card relative flex min-w-0 flex-col bg-card shadow-surface no-underline transition-[box-shadow,opacity,transform] duration-200 hover:shadow-raised",
    isDone ? "gap-[3px] rounded-[11px] px-2.5 py-[6.5px]" : "gap-1.5 rounded-[12px] px-[11px] py-[9px]",
    lit && "is-lit",
    dimmed && "opacity-[0.42]",
    hitTone === "move" && "is-hit",
    hitTone === "done" && "is-hit-done",
  );
  const footTone =
    !isDone && hasSteps
      ? card.column === "checking"
        ? "font-medium text-[hsl(var(--tone-warning-fg))]"
        : card.column === "next"
          ? "text-muted-foreground"
          : "font-medium text-[hsl(var(--tone-info-fg))]"
      : "text-muted-foreground";

  const body = (
    <>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className={cn("overflow-hidden text-foreground", isDone ? "truncate text-[12.5px] font-medium leading-[16px]" : "line-clamp-2 text-[13px] font-semibold leading-[17px]")}>
          {card.title}
        </span>
        {!isDone && card.summary ? (
          <span className={cn("truncate text-[11.5px] leading-[15.5px] text-muted-foreground", card.waitsOnOperator && "font-medium text-[hsl(var(--tone-warning-fg))]")}>
            {card.summary}
          </span>
        ) : null}
      </div>
      {hasSteps && card.steps ? <StepSegments done={card.steps.done} total={card.steps.total} column={card.column} /> : null}
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <span className={cn("inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[30%] bg-[var(--kb-chip-bg)]", isDone ? "h-4 w-4" : "h-5 w-5")}>
            <BoardAvatar url={card.avatarUrl} fallbackUrl={card.avatarFallbackUrl} name={card.agentName} size={isDone ? "xs" : "sm"} />
          </span>
          <span className="truncate text-[11.5px] leading-[15px] text-muted-foreground">{card.agentName}</span>
        </span>
        <span className={cn("shrink-0 whitespace-nowrap text-[11px] leading-[15px] tabular-nums", footTone)}>{card.footLabel}</span>
      </div>
    </>
  );

  if (!card.href) {
    return (
      <div ref={cardRef} data-board-card={card.id} data-board-col={card.column} className={cls}>
        {body}
      </div>
    );
  }
  return (
    <Link ref={cardRef} to={card.href} data-board-card={card.id} data-board-col={card.column} className={cls}>
      {body}
    </Link>
  );
}
