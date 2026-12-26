import { useEffect, useMemo, useRef } from "react";
import { QuietScroller } from "@/components/QuietScroller";
import { sourceRange } from "@/lib/reading-anchor/dom";
import { lineRanges } from "@/lib/reading-anchor/source-text";
import { cn } from "@/lib/utils";
import { FILE_PAGE_MARGIN } from "./file-page-margin";

/**
 * A text file with a range of lines highlighted and scrolled to: a search hit,
 * or a line the agent pointed at when it opened the file in a tab. Raw text,
 * since rendered Markdown has no line mapping; "Clear highlight" returns to
 * the normal view.
 */
export default function LineHighlightView({
  content,
  start,
  end,
  onDismiss,
}: {
  content: string;
  start: number;
  end?: number;
  onDismiss: () => void;
}) {
  const targetRef = useRef<HTMLDivElement | null>(null);
  const lines = useMemo(() => content.split(/\r?\n/), [content]);
  // Where each line is in the file, so the file tab keeps the reader's place when it opens the editor from here.
  const ranges = useMemo(() => lineRanges(content), [content]);
  const last = Math.min(end ?? start, lines.length);
  const first = Math.min(start, lines.length);

  useEffect(() => {
    targetRef.current?.scrollIntoView({ block: "center" });
  }, [first, last, content]);

  return (
    <div className={cn("w-full py-8", FILE_PAGE_MARGIN)}>
      <div className="bg-card border border-border rounded-xl shadow-sm overflow-hidden">
        <div className="flex items-center gap-2 px-4 py-2 border-b border-border text-xs text-muted-foreground">
          <span>
            {last !== first ? `Lines ${first}–${last}` : `Line ${first}`} highlighted
          </span>
          <button
            type="button"
            onClick={onDismiss}
            className="ml-auto hover:text-foreground transition-colors cursor-pointer"
          >
            Clear highlight
          </button>
        </div>
        <QuietScroller axis="x" className="p-4 overflow-x-auto font-mono text-xs leading-relaxed">
          {lines.map((ln, i) => {
            const n = i + 1;
            const inRange = n >= first && n <= last;
            return (
              <div
                key={n}
                ref={n === first ? targetRef : undefined}
                // The row itself never wraps, or a line wider than the view starts on the row below its number.
                className={cn("whitespace-pre", inRange && "bg-brand-icon/10 -mx-4 px-4")}
                {...sourceRange(ranges[i].start, ranges[i].end)}
              >
                <span aria-hidden="true" className="select-none inline-block w-12 pr-3 text-right text-muted-foreground/50">
                  {n}
                </span>
                <span>{ln || " "}</span>
              </div>
            );
          })}
        </QuietScroller>
      </div>
    </div>
  );
}
