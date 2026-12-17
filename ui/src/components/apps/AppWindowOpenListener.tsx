import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { useIsMobile } from "@/hooks/use-mobile";
import { openInThisWindow, readAppWindowOpen } from "./app-open-actions";

/** Takes what an app's own window asks this Arc window to open (`app-open-actions.ts`). Mounted once, in the router. */
export function AppWindowOpenListener() {
  const navigate = useNavigate();
  const phone = useIsMobile();
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const ask = readAppWindowOpen(event, window.location.origin);
      if (ask) openInThisWindow(ask, navigate, window, undefined, { phone });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [navigate, phone]);
  return null;
}
