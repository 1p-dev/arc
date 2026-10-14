import { Suspense } from "react";
import { Outlet } from "react-router-dom";
import { SidebarCollapseProvider } from "@/contexts/SidebarCollapseContext";

/**
 * The app shell for `?presentation=compact`: one chat, nothing around it.
 *
 * No topbar, no sidebar, no bottom bar, no admin rail -- a native Sidekick window
 * or an extension side panel has its own chrome and its own navigation. The
 * page below is the ordinary chat with every widget it normally has; this
 * layout only removes the parts that would duplicate the host window.
 *
 * It keeps two things the pages below depend on: the sidebar-collapse context
 * (Thread and the artifact workspace read it) and the `--mobile-fab-bottom`
 * variable the floating chat controls position themselves against. The
 * context here never reads or writes the main app's hidden choice
 * (`aa:sidebarHidden`), which a compact tab shares an origin with: there is no
 * sidebar and no top-left icon, so it is never hidden and the chat's top-left
 * controls keep the pinned inset.
 *
 * Links that open elsewhere are left alone: `target="_blank"` still opens in
 * the system browser, which is the WebView host's job to honour.
 */
export default function CompactLayout() {
  return (
    <SidebarCollapseProvider persistHidden={false}>
      <div
        data-presentation="compact"
        className="flex flex-col overflow-hidden bg-background"
        style={{
          height: "100dvh",
          ["--mobile-fab-bottom" as string]: "1.5rem",
        }}
      >
        <main
          data-sidebar-page-surface
          data-assist-surface="Chat"
          className="relative z-10 min-h-0 min-w-0 flex-1 overflow-hidden"
          style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
        >
          <Suspense fallback={<div className="h-full w-full" role="status" aria-label="Loading page" />}>
            <Outlet />
          </Suspense>
        </main>
      </div>
    </SidebarCollapseProvider>
  );
}
