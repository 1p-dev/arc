import { useLayoutEffect, type RefObject } from "react";
import { captureIn, scrollToAnchor, textSegments } from "@/lib/reading-anchor/dom";
import { useAnchorHandoff } from "./anchor-handoff";

/**
 * A text box editor in a file tab (plain text, raw Markdown, code) opens at the reader's place: scrolled so the text
 * that was at the top of the last view is at the top here, the caret on the first line in view or where the reader
 * double-clicked, and focused without the browser scrolling to wherever its caret was. Before, it was focused on
 * mount (`autoFocus`), which put the caret, and the view, at the start of the file.
 */
export function useTextEditorAnchor(scrollerRef: RefObject<HTMLDivElement | null>) {
  const handoff = useAnchorHandoff();
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const field = scroller?.querySelector("textarea");
    if (!scroller || !field) return;
    const caret = scrollToAnchor(scroller, textSegments(scroller, field, field.value), handoff?.take() ?? null);
    if (!handoff || handoff.takeFocus()) {
      field.setSelectionRange(caret, caret);
      field.focus({ preventScroll: true });
    }
    return handoff?.register({
      capture: () => captureIn(scroller, textSegments(scroller, field, field.value), field.selectionStart),
    });
  }, [handoff, scrollerRef]);
}
