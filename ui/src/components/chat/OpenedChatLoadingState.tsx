import { useEffect, useRef, useState } from "react";
import PlayerOneLoader from "@/components/PlayerOneLoader";
import { NewChatPageSkeleton } from "@/components/chat-home/NewChatPageSkeleton";
import { cn } from "@/lib/utils";

export const OPENED_CHAT_LOADER_DELAY_MS = 1_000;

interface OpenedChatLoadingStateProps {
  /** Time at which this route began loading. Preserves the delay across the
   *  route-fallback -> thread handoff. Defaults to this component's mount. */
  startedAt?: number;
  /** Cover the mounted chat while its hidden transcript settles. */
  overlay?: boolean;
}

export function OpenedChatLoadingState({
  startedAt,
  overlay = false,
}: OpenedChatLoadingStateProps) {
  const mountedAt = useRef(startedAt ?? Date.now());
  const loadingStartedAt = startedAt ?? mountedAt.current;
  const [visible, setVisible] = useState(
    () => Date.now() - loadingStartedAt >= OPENED_CHAT_LOADER_DELAY_MS,
  );

  useEffect(() => {
    const remaining = Math.max(
      0,
      OPENED_CHAT_LOADER_DELAY_MS - (Date.now() - loadingStartedAt),
    );
    if (remaining === 0) {
      setVisible(true);
      return;
    }

    setVisible(false);
    const timer = window.setTimeout(() => setVisible(true), remaining);
    return () => window.clearTimeout(timer);
  }, [loadingStartedAt]);

  return (
    <div
      data-opened-chat-loading
      data-loader-visible={visible}
      aria-busy="true"
      className={cn(
        "flex h-full min-h-0 w-full flex-1 items-center justify-center",
        // The route's own fallback stands in for the whole page, so it paints
        // the page. The overlay covers only the transcript region above the
        // composer, so it paints nothing: an opaque fill there hid the page's
        // wash (.page-backdrop) over the transcript and left it showing only in
        // the composer's row, which read as a strip behind the chat input.
        // What it covers is hidden by Thread instead (the viewport stays
        // invisible until the thread is revealed); it still takes the presses.
        overlay ? "absolute inset-0 z-[50]" : "bg-background",
      )}
    >
      <div
        data-opened-chat-loader-visual
        aria-hidden={visible ? undefined : true}
        className={visible
          ? "animate-[fade-in-soft_150ms_ease-out_both]"
          : "opacity-0"}
      >
        <PlayerOneLoader
          size="clamp(3.5rem, 11vw, 6rem)"
          label="Loading chat"
        />
      </div>
    </div>
  );
}

export function ChatPageLoadingState({
  openedChat,
  startedAt,
}: {
  openedChat: boolean;
  startedAt?: number;
}) {
  return openedChat ? (
    <OpenedChatLoadingState startedAt={startedAt} />
  ) : (
    <NewChatPageSkeleton />
  );
}
