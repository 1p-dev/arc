import { useCallback } from "react";
import { usePresentation } from "@/contexts/PresentationContext";
import { useGateway } from "@/gateway/hooks";
import { fullMapTargetFor, loadFullMapOpens, type FullMapTarget } from "@/lib/app-panel-view";
import { APP_WINDOW_FEATURES, arcAppPageHref, arcAppWindowHref } from "@/lib/app-routes";
import { useOpenAppInPanel } from "./useOpenAppInPanel";

const LIVE_ARC = "arc-live";
const LIVE_ARC_TITLE = "Live arc";

/**
 * "Open full map" (the Organisation pop-up): Live arc where the person chose (Frank, 25 Nov 2026, 14:48: "it should
 * open in preview pane", and a setting for it), the chat's own choice over every chat's. The preview pane beside this
 * chat by default. Never a page in this window: where the pane cannot take it (no chat on screen, the Sidekick panel,
 * which draws no tabs beside its chat, or a tab the runtime refused) it opens in a pop-out window instead. A browser
 * tab only when that is the choice. Answers where it went, for the tests.
 */
export function useOpenFullMap(sessionKey: string | undefined): () => Promise<FullMapTarget> {
  const gateway = useGateway();
  const { sidebar } = usePresentation();
  const openAppInPanel = useOpenAppInPanel(sessionKey);
  return useCallback(async () => {
    const target = fullMapTargetFor(await loadFullMapOpens(gateway ?? null), sessionKey);
    const view = sessionKey ? new URLSearchParams({ chat: sessionKey }).toString() : "";
    // The pane is beside a chat: with none on screen, or in the Sidekick panel, which draws no tabs, it cannot take it.
    if (target === "panel" && sessionKey && !sidebar && (await openAppInPanel(LIVE_ARC, LIVE_ARC_TITLE))) return "panel";
    if (target === "browser") {
      const page = arcAppPageHref(LIVE_ARC);
      if (page) window.open(`${page}${view ? `?${view}` : ""}`, "_blank", "noopener");
      return "browser";
    }
    const href = arcAppWindowHref(LIVE_ARC, view, sessionKey);
    // Not `noopener`: the window hands what the app asks to open back to this one (`app-open-actions.ts`).
    if (href) window.open(href, "_blank", APP_WINDOW_FEATURES);
    return "window";
  }, [gateway, sidebar, sessionKey, openAppInPanel]);
}
