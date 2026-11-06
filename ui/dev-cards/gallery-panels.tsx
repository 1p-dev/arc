/**
 * The panels gallery (private-repo/1p/plans/panels/): the real panels host (`PanelHost.tsx`, the band, the tab strip and the
 * tabs) beside a stand-in compact chat column, with a stand-in of the status corner's bell at the page's top right,
 * where the shell draws it while tabs are open (ruling 9). Nothing here ships; it is served by `vite` from `ui/` at
 * `/dev-cards/gallery-panels.html` and shot by `gallery-panels.shoot.mjs`.
 *
 * Query parameters: `tabs=1|2|4` (how many tabs are open), `theme=dark`.
 * The tabs are `url` tabs pointing at another gallery page on this origin, so the frame has something to draw.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { Bell } from "lucide-react";
import "../src/index.css";
import PanelHost from "../src/components/panels/PanelHost";
import type { PanelsApi } from "../src/components/panels/usePanels";
import type { PanelTab } from "../src/components/panels/types";
import { RightPanelProvider } from "../src/components/right-panel";
import { TooltipProvider } from "../src/components/ui/tooltip";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const count = Math.max(1, Math.min(4, Number(params.get("tabs") ?? "1") || 1));
document.documentElement.classList.toggle("dark", theme === "dark");

const TITLES = ["Q3 report", "Landing page", "Sales.xlsx", "Supplier portal"];

function tabsFor(n: number): PanelTab[] {
  return TITLES.slice(0, n).map((title, i) => ({
    id: `t${i + 1}`,
    kind: "url",
    title,
    source: { url: `/dev-cards/button-frames.html?tab=${i + 1}` },
    openedBy: "agent",
    openedAt: i,
  }));
}

function Gallery() {
  const [tabs, setTabs] = useState(() => tabsFor(count));
  const [activeTabId, setActive] = useState<string | null>(tabs[tabs.length - 1]?.id ?? null);
  const panels = useMemo<PanelsApi>(
    () => ({
      state: { tabs, activeTabId, rev: 1 },
      activeTab: tabs.find((t) => t.id === activeTabId) ?? null,
      open: async () => ({ ok: true }),
      focus: (id) => setActive(id),
      close: (id) => {
        const next = tabs.filter((t) => t.id !== id);
        setTabs(next);
        if (activeTabId === id) setActive(next[next.length - 1]?.id ?? null);
      },
      saveView: () => undefined,
    }),
    [tabs, activeTabId],
  );
  return (
    <div className="flex h-screen w-screen bg-background text-foreground" style={{ ["--shell-corner-w" as string]: "44px" }}>
      <div className="relative flex w-[34%] min-w-0 flex-col border-r border-border bg-background">
        <div className="absolute left-3 top-2.5 shell-float flex items-center gap-1 px-1">
          <span className="h-[26px] w-[26px] rounded-full bg-accent" />
          <span className="h-[26px] w-[26px] rounded-full bg-accent" />
        </div>
        <div className="mt-16 space-y-3 px-4 text-sm">
          <div className="ml-auto w-3/4 rounded-2xl bg-accent px-3 py-2">Build me a landing page and show the Q3 report.</div>
          <div className="w-11/12 text-muted-foreground">Done: the report and the page are open in tabs beside the chat.</div>
        </div>
      </div>
      <div className="min-w-0 flex-1">{tabs.length > 0 ? <PanelHost panels={panels} sessionKey="gallery" /> : null}</div>
      {/* The status corner while tabs are open: the bell alone, at the page's top right (Layout's corner layer). */}
      <div className="pointer-events-none absolute right-3 top-2.5">
        <span className="shell-float pointer-events-auto inline-flex w-8 items-center justify-center text-muted-foreground">
          <Bell className="h-4 w-4" />
        </span>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TooltipProvider>
      <RightPanelProvider artifactCount={0} hasWorkspace={false}>
        <Gallery />
      </RightPanelProvider>
    </TooltipProvider>
  </StrictMode>,
);
