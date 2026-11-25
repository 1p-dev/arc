import { type RefObject, useLayoutEffect, useMemo, useRef, useState } from "react";

import { NamePopupGroup } from "@/components/name-popup";
import { OverlayScrollbar } from "@/components/OverlayScrollbar";
import { OPEN_FIT_FLOOR } from "@/components/pan-zoom";
import { PanViewport } from "@/components/PanViewport";
import type { ZoomWheel } from "@/components/usePanZoom";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import { OrgChartFullPage } from "./OrgChartFullPage";
import { OrgChartLines, OrgChartTree } from "./OrgChartTree";
import { trayColumns } from "./org-chart-layout";
import { countNodes, defaultFocusId, nodeElement } from "./org-chart-nodes";
import type { OrgChartNode } from "./types";
import { useLiveNodes } from "./useLiveNodes";

/**
 * The box a chart sits in inline in the chat: a fixed height, about the room of a reply's card, inside which the chart
 * is moved by dragging (Frank, 17 November). The one place to change it; a page or a tab gives the chart whatever box
 * it has.
 */
export const INLINE_HEIGHT_CLASS = "h-[22rem]";

export type OrgChartProps = {
  /** The tree: its top row, each node with its children. */
  nodes: readonly OrgChartNode[];
  /** The chart's name: for a screen reader, and the full page's title. */
  title: string;
  /** The node to open centred on; the first top-row node with anything under it when not given. */
  focusId?: string | null;
  /**
   * Centre on `focusId` again: each new value brings that node back into view, as a person asks for it (a press on a
   * search result), even when `focusId` is the one already asked for. The chart's own centring (`PanViewport`'s
   * `focusKey`) is the only pan; nothing else moves the view.
   */
  focusNonce?: number;
  /** Fit the chart in the box (never below a legible zoom) when it mounts with a value and each time it changes; undefined never. */
  fitNonce?: number;
  /**
   * Show `nodes` at once, even while the pointer is on the chart or a node has focus: each new value does it once. For a
   * change the person asked for (a press that opens a group); any other new tree waits until they let go.
   */
  applyNonce?: number;
  /** A press on a node. Without it the chart is read only, and a press shows the node's popup. */
  onOpenNode?: (node: OrgChartNode) => void;
  /** What the page's assistant is told the full page is. */
  assistSurface?: string;
  /** The chart zooms (wheel at the cursor, pinch, + and − and fit), as the flow canvas does; false leaves its wheel to scroll it. Default true. */
  zoom?: boolean;
  /**
   * Which wheel zooms the chart in its card. `"always"` (the default) is a chart with the page to itself: an app's own
   * tab (`PlayerOneUI.orgChart`), a tab beside the chat. `"modifier"` is a chart drawn inline in a scrolling page, such
   * as a chat reply: only ctrl or cmd + wheel and a pinch zoom it; a plain wheel and a finger are the browser's, as for any box in a page.
   * The full page, which fills the window, always takes the plain wheel.
   */
  wheelZoom?: ZoomWheel;
  className?: string;
};

/**
 * An org chart: a tree of nodes drawn in plain layout (no graph library), kept as a component of its own for an
 * arc's divisions, as the team view took over the teams (private-repo/1p/plans/teams/PLAN.md, "Showing a team").
 *
 * - **It fills its box.** The chart takes the height its parent gives it (`INLINE_HEIGHT_CLASS` in the chat), wherever
 *   it is drawn: a page, the chat, a tab beside it, the full page.
 * - **It is dragged to bring things into view** (Frank, 17 November: "resizable"), as the helpers map is: a drag on the
 *   space between the nodes, a trackpad or a finger, the keyboard through the nodes; it opens centred on `focusId`. A
 *   press on a node is the node's own, so a pan never swallows a click.
 * - **It zooms** (Frank, 23 November: "dragged and wheel-zoomed like our other maps"): the wheel zooms at the cursor, two
 *   fingers pinch, and + and − and fit sit in the corner, from the one zoom `PanViewport` shares with the flow canvas.
 *   The chart is drawn at its natural width then, never wrapped to the box, and the wheel no longer scrolls it. Inline in
 *   a scrolling page (`wheelZoom="modifier"`) only ctrl or cmd + wheel zooms, so a chat reply's chart never takes the wheel the page needs.
 * - **It holds still under a hand** (Frank, 23 November): a new tree is not drawn while the pointer is on the chart or
 *   focus is in it, and when it is, nodes that arrive, go or move are followed by a short fade and glide
 *   (`useLiveNodes`, `motion.ts`), which `prefers-reduced-motion` turns off.
 * - **Full page** in its top right corner opens the same tree over the whole window, with the same drag.
 * - **On a phone** the panel draws the tree as indented lines, with the tree on the full page.
 * - A node's popup says its whole name after a 200 ms rest, one at a time.
 */
/** The panel's padding round the chart (`p-4`), and the step a measured box is rounded to, so a pixel of resize redraws nothing. */
const PANEL_PAD_PX = 32;
const FRAME_STEP_PX = 16;

/** The box the tree is drawn in, from the panel's own size: what the trays' width is chosen for (`trayColumns`). */
function useFrame(sectionRef: RefObject<HTMLElement | null>) {
  const [frame, setFrame] = useState<{ width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const section = sectionRef.current;
    if (!section) return;
    const read = () => {
      const step = (px: number) => Math.max(0, Math.round((px - PANEL_PAD_PX) / FRAME_STEP_PX) * FRAME_STEP_PX);
      const next = { width: step(section.clientWidth), height: step(section.clientHeight) };
      setFrame((was) => (was && was.width === next.width && was.height === next.height ? was : next));
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(section);
    return () => observer.disconnect();
  }, [sectionRef]);
  return frame;
}

export function OrgChart({ nodes: given, title, focusId, onOpenNode, assistSurface = "Org chart", zoom = true, wheelZoom = "always", focusNonce, fitNonce, applyNonce, className }: OrgChartProps) {
  const isMobile = useIsMobile();
  const linesRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const frame = useFrame(sectionRef);
  const { shown: nodes, handlers } = useLiveNodes(given, sectionRef, applyNonce);
  const focus = focusId === undefined ? defaultFocusId(nodes) : focusId;
  // A fresh nonce is a fresh key: PanViewport centres each time its key changes, and a null focus holds the view.
  const focusKey = focus !== null && focusNonce ? `${focus}#${focusNonce}` : focus;
  const onFocus = useMemo(() => (viewport: HTMLElement) => nodeElement(viewport, focus), [focus]);
  // As many nodes across a tray as the box suits: wide rows in a page, fewer in a side panel (Frank, 25 Nov 2026).
  const columns = useMemo(() => trayColumns(nodes, frame), [nodes, frame]);
  // A fit on open is done again once the box is measured, since the first draw has the trays' default width, and when
  // the box changes size, which lays the chart out anew. Never for a new tree in the same box: a group the person
  // opens widens its tray under their hand, and the view stays where they have it (Frank, 23 Nov: nothing moves under
  // the pointer).
  const fitKey = fitNonce ? `${fitNonce}:${frame ? `${frame.width}x${frame.height}` : "unmeasured"}` : undefined;
  if (countNodes(nodes) === 0) return null;

  return (
    <section
      ref={sectionRef}
      {...handlers}
      aria-label={`${title} chart`}
      data-org-chart-panel
      className={cn("relative flex h-full min-h-0 min-w-0 flex-col rounded-xl bg-card p-4 shadow-surface", className)}
    >
      <OrgChartFullPage title={title} focus={onFocus} focusKey={focusKey} zoom={zoom} assistSurface={`${assistSurface}, full page`}>
        {/* Its own popups: the same node is drawn under it too, and one id must not open two. */}
        <NamePopupGroup>
          <OrgChartTree nodes={nodes} title={title} onOpen={onOpenNode} columns={columns} />
        </NamePopupGroup>
      </OrgChartFullPage>
      <NamePopupGroup>
        {isMobile ? (
          // The lines are a list that is as tall as it needs; in a box of its own height (the chat's) it scrolls inside
          // it, on the card's own tone, instead of spilling over what follows.
          <div className="relative min-h-0 flex-1">
            <div ref={linesRef} className="scrollbar-none h-full overflow-y-auto overscroll-contain bg-card" data-org-chart-lines-scroll>
              <OrgChartLines nodes={nodes} title={title} onOpen={onOpenNode} />
            </div>
            <OverlayScrollbar scrollRef={linesRef} axis="y" />
          </div>
        ) : (
          // A chart wider or taller than the panel moves inside it, in the helpers map's viewport without its grid:
          // dragged by the space between nodes and zoomed by the wheel; without `zoom`, scrolled by the wheel, a
          // trackpad or a finger (natively, so the page still scrolls past it). p-1 keeps a keyboard focus ring (2px
          // plus its 1px offset) inside the box.
          <PanViewport
            data-org-chart="tree"
            className="min-h-0 flex-1"
            viewportClassName="h-full p-1"
            focus={onFocus}
            focusKey={focusKey}
            nativeTouch
            zoom={zoom}
            zoomWheel={wheelZoom}
            fitKey={fitKey}
            // It opens fitted, but never below a zoom where a node's name reads; the rest is reached by panning.
            fitFloor={OPEN_FIT_FLOOR}
          >
            <OrgChartTree nodes={nodes} title={title} onOpen={onOpenNode} columns={columns} />
          </PanViewport>
        )}
      </NamePopupGroup>
    </section>
  );
}
