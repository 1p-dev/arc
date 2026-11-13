import type { ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { cn } from "@/lib/utils";
import type { PinnedList } from "./pins-answer";
import { heavyText, totalText } from "./pinned-words";
import type { PinnedLoad } from "./usePinnedItems";

/**
 * The top of both Pinned items pages: what pinned items are, with the total against the limit once the list is in
 * (and the note that the items are heavy, past the warning's size, so an add that crosses it says so where it was
 * made), then the read's own states (loading, failed with a way to try again, a chat the runtime holds no record of
 * yet). `children` is the page itself, drawn once the list is in.
 */
export function PinnedIntro({
  load,
  readOnly,
  retry,
  children,
}: {
  load: PinnedLoad;
  readOnly: boolean;
  retry: () => void;
  children: (list: PinnedList) => ReactNode;
}) {
  const list = load.status === "ready" ? load.list : null;
  const limit = list?.limits?.bytes ?? null;
  const pastWarning = list?.limits ? list.totalBytes > list.limits.warningBytes : false;
  return (
    <>
      <div className="mb-8 flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
        <p className="max-w-xl text-sm text-muted-foreground">
          Pinned items reach the model at the start of the chat and again after every compaction.
        </p>
        {list ? (
          <p
            data-pinned-total
            data-past-warning={pastWarning || undefined}
            className={cn(
              "shrink-0 text-sm tabular-nums text-muted-foreground",
              pastWarning && "text-[hsl(var(--status-warn))]",
            )}
          >
            Total{" "}
            <span className={cn("font-semibold", !pastWarning && "text-foreground")}>
              {totalText(list.totalBytes, limit)}
            </span>
          </p>
        ) : null}
      </div>

      {list?.limits && pastWarning ? (
        <Notice tone="warning" accent data-pinned-warning className="-mt-4 mb-8">
          <NoticeText>{heavyText(list.totalBytes, list.limits.warningBytes)}</NoticeText>
        </Notice>
      ) : null}

      {load.status === "loading" && (
        <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
          Loading pinned items…
        </p>
      )}

      {load.status === "failed" && (
        <Notice tone="danger" accent role="alert">
          <NoticeTitle>The pinned items could not be loaded</NoticeTitle>
          <NoticeText>Check the connection and try again.</NoticeText>
          <Button type="button" variant="outline" className="mt-2 h-8 px-3 text-xs" onClick={retry}>
            Try again
          </Button>
        </Notice>
      )}

      {/* The runtime holds no record of the chat yet: a new chat has none until its first message. */}
      {load.status === "unavailable" && (
        <p data-pinned-unavailable className="max-w-2xl text-sm text-muted-foreground">
          {readOnly
            ? "Nothing is pinned to this chat."
            : "Nothing can be pinned to this chat until it has started. Send it a message first."}
        </p>
      )}

      {list ? children(list) : null}
    </>
  );
}
