/**
 * A card tab's body: the chat's own card mount in a column of the tab's width, scrolled by the tab. When the agent
 * redraws the card in the same tab (`ui_show` with the tab's `tabId`, a new card in place of the old), the tab keeps
 * the old card on screen while the new one loads and draws, unseen, at the same width; once it has drawn it takes the
 * old one's place in the same frame, and the tab keeps its scroll position (operator, 2026-11-07: the tab jumped to
 * the top and blinked through an empty placeholder). The unseen card takes no room and no focus.
 */
import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { MessageCallbacksContext, type MessageCallbacks } from "@/components/assistant-ui/thread/contexts";
import { CardTabMenu } from "@/components/chat-items/CardTabMenu";
import { UiCardEntry, type CardPlaceControl } from "@/components/ui-cards/chat/UiCardEntry";
import { TabColumn } from "./TabColumn";

/** Where the incoming card draws unseen: over the shown one, inside the column's padding, at its width. */
const UNSEEN: CSSProperties = { position: "absolute", top: 24, left: 20, right: 20, visibility: "hidden", pointerEvents: "none" };

export function CardTabBody({ uiId, openedBy, callbacks }: { uiId: string; openedBy?: "agent" | "operator"; callbacks: MessageCallbacks }) {
  const [shown, setShown] = useState(uiId);
  const scroller = useRef<HTMLDivElement>(null);
  const kept = useRef<number | null>(null);
  const incoming = uiId !== shown ? uiId : null;
  const swap = useCallback(() => {
    kept.current = scroller.current?.scrollTop ?? null;
    setShown(uiId);
  }, [uiId]);
  // The menu on the band, drawn from the card: it is off while an answer is on its way.
  const placeControl = useCallback<CardPlaceControl>(
    ({ title, answering, unsent, refusal }) => <CardTabMenu uiId={shown} title={title} answering={answering} unsent={unsent} refusal={refusal} openedBy={openedBy} />,
    [shown, openedBy],
  );
  // The swap's commit, before the paint: the scroll position the old card had, as far as the new one's height allows.
  useLayoutEffect(() => {
    if (kept.current === null || !scroller.current) return;
    scroller.current.scrollTop = kept.current;
    kept.current = null;
  }, [shown]);
  return (
    <TabColumn scrollRef={scroller} data-card-tab={shown}>
      <MessageCallbacksContext.Provider value={callbacks}>
        {[shown, ...(incoming ? [incoming] : [])].map((id) => (
          <div key={id} style={id === incoming ? UNSEEN : undefined} aria-hidden={id === incoming ? true : undefined} data-card-incoming={id === incoming ? "" : undefined}>
            <UiCardEntry args={{}} result={{ uiId: id }} isRunning={false} onSettled={id === incoming ? swap : undefined} placeControl={id === shown ? placeControl : undefined} placeControlApart />
          </div>
        ))}
      </MessageCallbacksContext.Provider>
    </TabColumn>
  );
}
