/**
 * A card tab's body: the chat's own card mount in a column of the tab's width, scrolled by the tab. When the agent
 * redraws the card in the same tab (`ui_show` with the tab's `tabId`, a new card in place of the old), the tab keeps
 * the old card on screen while the new one loads and draws, unseen, at the same width; once it has drawn it takes the
 * old one's place in the same frame, and the tab keeps its scroll position (operator, 2026-11-07: the tab jumped to
 * the top and blinked through an empty placeholder). The unseen card takes no room and no focus.
 */
import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { MessageCallbacksContext, type MessageCallbacks } from "@/components/assistant-ui/thread/contexts";
import { OverlayScrollbar } from "@/components/OverlayScrollbar";
import { UiCardEntry } from "@/components/ui-cards/chat/UiCardEntry";

/** Where the incoming card draws unseen: over the shown one, inside the column's padding, at its width. */
const UNSEEN: CSSProperties = { position: "absolute", top: 24, left: 20, right: 20, visibility: "hidden", pointerEvents: "none" };

export function CardTabBody({ uiId, callbacks }: { uiId: string; callbacks: MessageCallbacks }) {
  const [shown, setShown] = useState(uiId);
  const scroller = useRef<HTMLDivElement>(null);
  const kept = useRef<number | null>(null);
  const incoming = uiId !== shown ? uiId : null;
  const swap = useCallback(() => {
    kept.current = scroller.current?.scrollTop ?? null;
    setShown(uiId);
  }, [uiId]);
  // The swap's commit, before the paint: the scroll position the old card had, as far as the new one's height allows.
  useLayoutEffect(() => {
    if (kept.current === null || !scroller.current) return;
    scroller.current.scrollTop = kept.current;
    kept.current = null;
  }, [shown]);
  return (
    // The thin overlay bar, which takes no room, so the card never shifts when it grows past the tab (operator,
    // 25 Nov 2026): the native bar is hidden, as PageShell's is.
    <div className="relative h-full">
      <div ref={scroller} data-card-tab={shown} className="scrollbar-none h-full overflow-y-auto">
        <div className="relative mx-auto max-w-2xl px-5 py-6">
          <MessageCallbacksContext.Provider value={callbacks}>
            {[shown, ...(incoming ? [incoming] : [])].map((id) => (
              <div key={id} style={id === incoming ? UNSEEN : undefined} aria-hidden={id === incoming ? true : undefined} data-card-incoming={id === incoming ? "" : undefined}>
                <UiCardEntry args={{}} result={{ uiId: id }} isRunning={false} onSettled={id === incoming ? swap : undefined} />
              </div>
            ))}
          </MessageCallbacksContext.Provider>
        </div>
      </div>
      <OverlayScrollbar scrollRef={scroller} />
    </div>
  );
}
