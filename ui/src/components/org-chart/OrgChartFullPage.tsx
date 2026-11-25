import type { ReactNode } from "react";
import { Expand, X } from "lucide-react";

import { PanViewport } from "@/components/PanViewport";
import { PANEL_BAND_BUTTON } from "@/components/panels/panel-controls-slot";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

/**
 * The button in the chart card's top right corner: the band's round icon button (as the tabs' Full screen is), on a
 * disc of the card's own tone with the surface shadow, as a card's copy button is, so a node panned under it never
 * shows through. Its 32px take a 44px press.
 */
const CORNER_BUTTON = cn(PANEL_BAND_BUTTON, "absolute right-2 top-2 z-10 bg-card shadow-surface before:absolute before:-inset-1.5");

/** The close at the full page's top right: the same button, where the corner's bell stands, 10px down and 12px in. */
const CLOSE_BUTTON = cn(PANEL_BAND_BUTTON, "relative before:absolute before:-inset-1.5");

/**
 * The dialog primitive over the whole window, in the page's tone, as the app's other full-window views (a skill's
 * preview, the markdown editor) are, kept inside the safe areas. It fades and grows from 95% where it stands; the
 * primitive's slides from the window's middle are for a centred dialog, and tailwind-merge keeps both sets, so the
 * overrides are `!important` (as `chat-settings/frame-layout.ts` does for its sheet).
 */
const FULL_PAGE = cn(
  "inset-0 flex h-auto max-h-none max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none border-0 bg-background p-0 shadow-none sm:rounded-none",
  "pb-safe-bottom pl-safe-left pr-safe-right pt-safe-top",
  "data-[state=open]:!slide-in-from-left-0 data-[state=open]:!slide-in-from-top-0 data-[state=closed]:!slide-out-to-left-0 data-[state=closed]:!slide-out-to-top-0",
  "motion-reduce:data-[state=closed]:animate-none motion-reduce:data-[state=open]:animate-none",
);

/**
 * The chart over the whole page, from **Full page** in the chart card's top right corner: titled with the chart's
 * name, with a close at the top right. The same tree as the panel, at every width (a phone's panel draws indented
 * lines; here there is room for the tree), in the shared `PanViewport` with the panel's pan, wheel (zoom, as the panel's),
 * keyboard and touch, opened centred on `focusKey`'s node. Escape or the close shuts it and focus goes back to the button. A node
 * pressed here runs the chart's action over the full page, which stays open under it.
 */
export function OrgChartFullPage({
  title,
  focus,
  focusKey,
  zoom,
  assistSurface,
  children,
}: {
  title: string;
  /** The node to open centred on, found in the viewport. */
  focus: (viewport: HTMLElement) => Element | null;
  focusKey: string | null;
  /** The chart zooms here as it does in the panel. */
  zoom: boolean;
  /** What the page's assistant is told the surface is. */
  assistSurface: string;
  /** The chart's tree. */
  children: ReactNode;
}) {
  return (
    <Dialog>
      <DialogTrigger className={CORNER_BUTTON} aria-label="Full page" title="Full page">
        <Expand aria-hidden className="h-4 w-4" />
      </DialogTrigger>
      <DialogContent showCloseButton={false} data-org-chart-full-page="" data-assist-surface={assistSurface} className={FULL_PAGE}>
        <div className="flex shrink-0 items-center gap-3 pl-4 pr-3 pt-2.5">
          <DialogTitle className="min-w-0 flex-1 truncate text-base font-semibold leading-8 tracking-normal">{title}</DialogTitle>
          <DialogDescription className="sr-only">Org chart</DialogDescription>
          <DialogClose className={CLOSE_BUTTON} aria-label="Close" title="Close">
            <X aria-hidden className="h-4 w-4" />
          </DialogClose>
        </div>
        <PanViewport
          data-org-chart="tree"
          className="min-h-0 flex-1"
          viewportClassName="h-full p-6"
          focus={focus}
          focusKey={focusKey}
          nativeTouch
          zoom={zoom}
        >
          {/* Centred down the page as well when it all fits; `safe` keeps the top reachable when it does not. */}
          <div className="flex min-h-full flex-col [justify-content:safe_center]">{children}</div>
        </PanViewport>
      </DialogContent>
    </Dialog>
  );
}
