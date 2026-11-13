import { useId, useState } from "react";
import { Loader2 } from "lucide-react";
import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { PastCompactionRow } from "./PastCompactionRow";
import type { CompactionHistory } from "./useCompactionHistory";

/** How many compactions show before "Show all": a chat that has been compacted many times keeps the list short. */
const SHOWN_AT_FIRST = 10;

/**
 * The tab's list of the chat's finished compactions, newest first: a heading with the count beside it, then the rows
 * on one surface. A compaction that ends adds its row (the tab reads the list again, `CompactionTab`). The list is
 * the one the chat's own compaction results read, and a compaction that failed, was skipped or was cancelled is not
 * in it.
 */
export function PastCompactions({ history, onRetry }: { history: CompactionHistory; onRetry: () => void }) {
  const headingId = useId();
  const [showAll, setShowAll] = useState(false);
  const rows = history.status === "ready" ? history.rows : [];
  const shown = showAll ? rows : rows.slice(0, SHOWN_AT_FIRST);
  const now = new Date();

  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <SubsectionHeader
        headingId={headingId}
        title="Past compactions"
        note={history.status === "ready" ? <span data-past-compactions-count>{rows.length}</span> : undefined}
        description="Each time this chat shortened its older conversation. Open one to read the summary that replaced it."
      />

      {history.status === "loading" && (
        <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
          Loading past compactions…
        </p>
      )}

      {history.status === "failed" && (
        <Notice tone="danger" accent role="alert">
          <NoticeTitle>The past compactions could not be loaded</NoticeTitle>
          <NoticeText>Check the connection and try again.</NoticeText>
          <Button type="button" variant="outline" className="mt-2 h-8 px-3 text-xs" onClick={onRetry}>
            Try again
          </Button>
        </Notice>
      )}

      {history.status === "ready" && rows.length === 0 && (
        // What the list says when it has no rows, as a row of the same surface.
        <div className={SECTION_LIST_CLASS}>
          <p className="px-5 py-3 text-sm text-muted-foreground">
            No compactions yet. The first one will appear here when this chat is compacted.
          </p>
        </div>
      )}

      {shown.length > 0 && (
        <ul data-past-compactions-list className={SECTION_LIST_CLASS}>
          {shown.map((row) => (
            <PastCompactionRow key={row.operationId} row={row} now={now} />
          ))}
        </ul>
      )}

      {!showAll && rows.length > SHOWN_AT_FIRST && (
        <Button type="button" variant="ghost" className="h-8 px-3 text-xs" onClick={() => setShowAll(true)}>
          Show all {rows.length}
        </Button>
      )}
    </section>
  );
}
