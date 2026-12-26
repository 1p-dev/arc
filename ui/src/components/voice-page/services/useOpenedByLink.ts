import { useEffect, useRef, type RefObject } from "react";

/** Brings a part that a link opened into view, once, as the page arrives; a press that opens one moves nothing. */
export function useOpenedByLink(open: boolean): RefObject<HTMLDivElement> {
  const part = useRef<HTMLDivElement>(null);
  const openedByLink = useRef(open);
  useEffect(() => {
    if (openedByLink.current) part.current?.scrollIntoView({ block: "start" });
  }, []);
  return part;
}
