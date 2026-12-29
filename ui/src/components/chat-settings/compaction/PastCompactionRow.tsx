import { useId, useState } from "react";
import { ChevronRight } from "lucide-react";
import { CompactionReportBody } from "@/components/chat/CompactionReportPanel";
import { MODEL_ROW_HOVER_FILL } from "@/components/model-row-surface";
import { ExpandingBody } from "@/components/ui/ExpandingBody";
import { compactionTurnLabel, type CompactionReportRow } from "@/lib/compaction-report-rows";
import { compactionStarterText } from "@/lib/compaction-starter";
import { formatExactTokens } from "@/lib/exact-tokens";
import { cn } from "@/lib/utils";
import { formatWhen } from "./compaction-text";

/**
 * One finished compaction, a row of the list's one surface: when and the turns it covers on the first line, what
 * started it under that, and how much it freed at the right, where the figures of every row line up (they wrap under
 * the rest when the row is narrow). The last two show when the list carries them. Opening the row shows the summary
 * that replaced the older conversation, in the body the chat's own compaction result opens, so the two read alike.
 */
export function PastCompactionRow({ row, now }: { row: CompactionReportRow; now: Date }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const when = row.createdAt ? formatWhen(row.createdAt, now) : "";
  const range = compactionTurnLabel(row.coveredRange.firstTurnNo, row.coveredRange.lastTurnNo);
  const starter = compactionStarterText(row);
  const sizes = row.sizes
    ? `~${formatExactTokens(row.sizes.sourcePrefixTokens)} → ~${formatExactTokens(row.sizes.replacementTokens)} tokens`
    : null;

  return (
    <li data-past-compaction={row.operationId} className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((current) => !current)}
        className={cn(
          "flex w-full min-w-0 items-start gap-3 px-5 py-3 text-left transition-colors focus-visible:outline-offset-[-2px]",
          // The first and last rows follow the surface's corners, so their fill never squares them off.
          "[li:first-child>&]:rounded-t-xl",
          !open && "[li:last-child>&]:rounded-b-xl",
          // The house's row hover. Not its focus fill: a row pressed open keeps focus, and would stay filled as if
          // still hovered; the keyboard's ring says where focus is.
          MODEL_ROW_HOVER_FILL,
          "focus-within:bg-transparent",
        )}
      >
        <ChevronRight
          aria-hidden="true"
          className={cn(
            "mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
          <span className="min-w-0">
            <span className="block text-sm font-medium leading-5 text-foreground">
              {[when, range].filter(Boolean).join(" · ") || "Compaction"}
            </span>
            {starter ? (
              <span data-past-compaction-starter className="block text-xs leading-[18px] text-muted-foreground">
                {starter}
              </span>
            ) : null}
          </span>
          {sizes ? (
            <span data-past-compaction-sizes className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {sizes}
            </span>
          ) : null}
        </span>
      </button>
      <ExpandingBody open={open}>
        <div id={panelId} className="pb-4 pl-12 pr-5">
          <CompactionReportBody
            completion={row.sizes ? { reduction: row.sizes } : undefined}
            loading={false}
            error={null}
            data={{
              summary: row.report,
              firstTurnNo: row.coveredRange.firstTurnNo,
              lastTurnNo: row.coveredRange.lastTurnNo,
            }}
          />
        </div>
      </ExpandingBody>
    </li>
  );
}
