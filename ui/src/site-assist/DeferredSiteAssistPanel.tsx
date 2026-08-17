/**
 * When the assist panel mounts.
 *
 * The panel and its chunk stay unloaded until the chat is actually opened, so
 * a page load never pays for a panel nobody asked for.
 *
 * This lives beside the panel deliberately. It used to sit in App.tsx, where a
 * stale `isMobile` gate outlived the two inside the panel itself: removing
 * those two left the chat still drawing nothing, because this wrapper returned
 * null before the panel was ever mounted. One home for "does the panel render"
 * means the next answer cannot drift away from the panel it governs.
 */
import { Suspense } from "react";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { useSiteAssist } from "./SiteAssistContext";

const SiteAssistPanel = lazyWithRetry(() => import("./SiteAssistPanel"));

export function DeferredSiteAssistPanel() {
  const { isOpen } = useSiteAssist();

  if (!isOpen) return null;

  return (
    <Suspense fallback={null}>
      <SiteAssistPanel />
    </Suspense>
  );
}
