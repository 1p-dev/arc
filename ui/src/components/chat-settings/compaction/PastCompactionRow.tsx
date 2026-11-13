import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { CompactionReportBody } from "@/components/chat/CompactionReportPanel";
import { compactionTurnLabel, type CompactionReportRow } from "@/lib/compaction-report-rows";
import { compactionStarterText } from "@/lib/compaction-starter";
import { formatExactTokens } from "@/lib/exact-tokens";
import { cn } from "@/lib/utils";
import { formatWhen } from "./compaction-text";

/**
 * One finished compaction: when, the turns it covers, what started it and how
 * much it freed (the last two when the list carries them). Opening the row
 * shows the summary that replaced the older conversation, in the body the chat's
 * own compaction result opens, so the two read alike.
 */
export function PastCompactionRow({ row, now }: { row: CompactionReportRow; now: Date }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const when = row.createdAt ? formatWhen(row.createdAt, now) : "";
  const range = compactionTurnLabel(row.coveredRange.firstTurnNo, row.coveredRange.lastTurnNo);
  const detail = [
    compactionStarterText(row),
    row.sizes
      ? `~${formatExactTokens(row.sizes.sourcePrefixTokens)} → ~${formatExactTokens(row.sizes.replacementTokens)} tokens`
      : null,
  ].filter((part): part is string => part !== null);

  return (
    <li data-past-compaction={row.operationId} className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((current) => !current)}
        className="flex w-full min-w-0 items-start gap-2 rounded-lg py-2.5 text-left transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
            !open && "-rotate-90",
          )}
        />
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-foreground">
            {[when, range].filter(Boolean).join(" · ") || "Compaction"}
          </span>
          {detail.length > 0 && (
            <span className="block text-xs leading-4 text-muted-foreground">{detail.join(" · ")}</span>
          )}
        </span>
      </button>
      {open && (
        <div id={panelId} className="pb-3 pl-[22px]">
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
      )}
    </li>
  );
}
