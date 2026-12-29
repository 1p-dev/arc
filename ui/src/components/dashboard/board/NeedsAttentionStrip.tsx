import { useState } from "react";
import { Link } from "react-router-dom";
import { AlertCircle, ChevronRight, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import type { BoardAttentionItem } from "./board-model";

const INITIAL_VISIBLE = 3;

export function NeedsAttentionStrip({ items, hasMore = false }: { items: readonly BoardAttentionItem[]; hasMore?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  if (items.length === 0 && !hasMore) return null;
  const visible = expanded ? items : items.slice(0, INITIAL_VISIBLE);
  const hiddenCount = items.length - visible.length;
  const moreCls = "flex min-h-[26px] w-full items-center border-t border-border py-1 pl-8 pr-2.5 text-left text-[11.5px] font-medium leading-[15px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground";

  return (
    <section aria-label="Needs attention" className="kb-attn grid grid-cols-[auto_minmax(0,1fr)] items-stretch overflow-hidden rounded-[12px] bg-card shadow-surface" data-board-attention="">
      <div className="kb-attn-side flex items-start gap-1.5 whitespace-nowrap border-r border-border px-3 py-1.5 text-[11.5px] font-semibold leading-[16px] text-muted-foreground">
        <span>Needs attention</span>
        <span className="inline-grid h-4 min-w-[18px] place-items-center rounded-full [corner-shape:round] bg-[var(--kb-chip-bg)] px-[5px] text-[10.5px] font-semibold tabular-nums text-foreground">{items.length}{hasMore ? "+" : ""}</span>
      </div>
      <div className="flex min-w-0 flex-col">
        {visible.map((item, idx) => {
          const Icon = item.tone === "danger" ? AlertCircle : TriangleAlert;
          const cls = cn("kb-attn-row group grid min-h-[28px] w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 px-2.5 py-1 text-left transition-colors hover:bg-accent", idx > 0 && "border-t border-border");
          const body = (
            <>
              <span className={cn("inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center", item.tone === "danger" ? "text-[hsl(var(--tone-danger-fg))]" : "text-[hsl(var(--tone-warning-fg))]")} aria-hidden="true">
                <Icon className="h-3.5 w-3.5" />
              </span>
              <span className="flex min-w-0 flex-wrap items-baseline gap-x-[9px] gap-y-0.5">
                <span className="break-words text-[12.5px] font-medium leading-[16px] text-foreground">{item.what}</span>
                <span className="whitespace-nowrap text-[11.5px] leading-[15px] text-muted-foreground">{item.where}</span>
              </span>
              {item.href ? <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-70 transition-transform group-hover:translate-x-0.5 group-hover:opacity-100" /> : <span className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            </>
          );
          return item.href ? <Link key={item.id} to={item.href} className={cls}>{body}</Link> : <div key={item.id} className={cls}>{body}</div>;
        })}
        {hiddenCount > 0 ? (
          <button type="button" aria-expanded={false} className={moreCls} onClick={() => setExpanded(true)}>and {hiddenCount} more</button>
        ) : expanded && items.length > INITIAL_VISIBLE ? (
          <button type="button" aria-expanded={true} className={moreCls} onClick={() => setExpanded(false)}>Show fewer</button>
        ) : null}
        {hasMore ? <Link to="/inbox" className={moreCls}>More in Inbox</Link> : null}
      </div>
    </section>
  );
}
