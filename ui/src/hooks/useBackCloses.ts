import { useEffect, useRef } from "react";

import { useIsMobile } from "@/hooks/use-mobile";
import { backLayers } from "@/lib/back-closes";

/**
 * On a phone, the phone's own Back closes this layer while it is open (lib/back-closes.ts): the sheet primitives and
 * the Menu take it, so every sheet, the person's panel and the Menu close on Back, the top one first. A desktop keeps
 * Back for leaving the page.
 */
export function useBackCloses(open: boolean, close: () => void): void {
  const phone = useIsMobile();
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open || !phone) return;
    return backLayers().open(() => closeRef.current());
  }, [open, phone]);
}
