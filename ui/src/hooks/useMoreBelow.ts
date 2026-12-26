import { useEffect, useState } from "react";

/** Whether a scrolling element has more below what shows: `ref` goes on the element. */
export function useMoreBelow(): { ref: (element: HTMLElement | null) => void; moreBelow: boolean } {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [moreBelow, setMoreBelow] = useState(false);
  useEffect(() => {
    if (!element) {
      setMoreBelow(false);
      return;
    }
    const measure = () => setMoreBelow(element.scrollTop + element.clientHeight < element.scrollHeight - 1);
    measure();
    element.addEventListener("scroll", measure, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    // Its children too: words that arrive later make the text longer, not the box.
    for (const observed of [element, ...element.children]) observer?.observe(observed);
    const added = new MutationObserver(measure);
    added.observe(element, { childList: true, subtree: true, characterData: true });
    return () => {
      element.removeEventListener("scroll", measure);
      observer?.disconnect();
      added.disconnect();
    };
  }, [element]);
  return { ref: setElement, moreBelow };
}
