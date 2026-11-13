import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { cn } from "@/lib/utils";
import { progressText } from "./compact-now";
import { CompactNowButton } from "./CompactNowButton";
import { PastCompactionRow } from "./PastCompactionRow";
import { useCompactNow } from "./useCompactNow";
import { useCompactionHistory } from "./useCompactionHistory";

/** How many compactions show before "Show all": a chat that has been compacted many times keeps the list short. */
const SHOWN_AT_FIRST = 10;

/**
 * The tab's second section: the chat's finished compactions, newest first, and
 * "Compact now" with the compaction in progress. A compaction that ends adds its
 * row. The list is the one the chat's own compaction results read, and a
 * compaction that failed, was skipped or was cancelled is not in it.
 */
export function PastCompactions({ sessionKey, readOnly }: { sessionKey: string; readOnly: boolean }) {
  const { history, reload, retry } = useCompactionHistory(sessionKey);
  const { phase, notice, press } = useCompactNow(sessionKey, reload);
  const [showAll, setShowAll] = useState(false);
  const rows = history.status === "ready" ? history.rows : [];
  const shown = showAll ? rows : rows.slice(0, SHOWN_AT_FIRST);
  const now = new Date();
  const progress = phase === "idle" ? null : progressText(phase);

  return (
    <section aria-labelledby="past-compactions-heading">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 id="past-compactions-heading" className="text-sm font-semibold text-foreground">
            Past compactions
            {history.status === "ready" && (
              <span className="ml-2 font-normal tabular-nums text-muted-foreground">{rows.length}</span>
            )}
          </h3>
          <p className="mt-0.5 text-xs leading-4 text-muted-foreground">
            Each time this chat shortened its older conversation. Open one to read the summary that replaced it.
          </p>
        </div>
        {!readOnly && <CompactNowButton busy={phase !== "idle"} onPress={() => void press()} />}
      </div>

      {/* Always on the page, so a change of text is announced; it takes no room while it is empty. */}
      <p role="status" className={cn("text-xs leading-4 text-muted-foreground", (progress ?? notice) && "mt-2")}>
        {progress ?? notice}
      </p>

      {history.status === "loading" && (
        <p role="status" className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
          Loading past compactions…
        </p>
      )}

      {history.status === "failed" && (
        <Notice tone="danger" accent role="alert" className="mt-3">
          <NoticeTitle>The past compactions could not be loaded</NoticeTitle>
          <NoticeText>Check the connection and try again.</NoticeText>
          <Button type="button" variant="outline" className="mt-2 h-8 px-3 text-xs" onClick={retry}>
            Try again
          </Button>
        </Notice>
      )}

      {history.status === "ready" && rows.length === 0 && (
        <p className="mt-3 text-xs text-muted-foreground">
          No compactions yet. The first one will appear here when this chat is compacted.
        </p>
      )}

      {shown.length > 0 && (
        <ul className="mt-3 divide-y divide-border">
          {shown.map((row) => (
            <PastCompactionRow key={row.operationId} row={row} now={now} />
          ))}
        </ul>
      )}

      {!showAll && rows.length > SHOWN_AT_FIRST && (
        <Button
          type="button"
          variant="ghost"
          className="mt-2 h-8 px-3 text-xs"
          onClick={() => setShowAll(true)}
        >
          Show all {rows.length}
        </Button>
      )}
    </section>
  );
}
