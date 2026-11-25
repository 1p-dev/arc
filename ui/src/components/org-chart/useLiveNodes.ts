import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type RefObject } from "react";

import { idsOf, mergeLeaving, shapeOf } from "./live-tree";
import { NODE_ENTER_MS, NODE_EASE, NODE_EXIT_MS, NODE_MOVE_MS, prefersReducedMotion } from "./motion";
import type { OrgChartNode } from "./types";

/** Where each node stood on screen, by the chart it is drawn in (the panel's, or the full page's) and its id. */
type Rects = Map<string, DOMRect>;

/** The chart's trees in the document: the panel's, and the full page's while it is open. */
function treeRoots(section: HTMLElement | null): HTMLElement[] {
  return section ? [section, ...document.querySelectorAll<HTMLElement>("[data-org-chart-full-page]")] : [];
}

function nodeElements(section: HTMLElement | null): Array<{ key: string; id: string; el: HTMLElement }> {
  return treeRoots(section).flatMap((root, index) =>
    [...root.querySelectorAll<HTMLElement>("[data-org-chart-node]")].map((el) => {
      const id = el.getAttribute("data-org-chart-node") ?? "";
      return { key: `${index}|${id}`, id, el };
    }),
  );
}

function measure(section: HTMLElement | null): Rects {
  return new Map(nodeElements(section).map(({ key, el }) => [key, el.getBoundingClientRect()]));
}

/** The picture's zoom where `el` is drawn: a screen distance is this many times a distance inside the picture. */
function zoomOf(el: HTMLElement): number {
  return Number(el.closest("[data-pan-zoom]")?.getAttribute("data-pan-zoom")) || 1;
}

/**
 * What a chart shows of the tree it is given, and how a change reaches the screen.
 *
 * - **The screen never moves under input** (Frank, 23 November). While the pointer is on the chart (its panel or its
 *   full page) or focus is inside it, a new tree is held, and shown when the pointer leaves and focus goes (or a new
 *   tree is the same as what is shown). Nothing is added, removed or re-sorted under a hand.
 * - **A change that is shown is followed.** A node that arrives fades and grows in, one that goes stays to fade out and
 *   is then dropped, one that moves (a reorder, or the room another node took) glides from where it stood, by FLIP
 *   (measured before, measured after, played from the difference). Under `prefers-reduced-motion` the change is
 *   applied at once and nothing plays. The first tree is drawn settled.
 * - **A change the person asked for is shown at once**, under their hand too: each new `nowKey` applies the tree it
 *   comes with (a press that opens a group of nodes; A-1123-01). Without it the press would seem to do nothing until
 *   the pointer left.
 */
export function useLiveNodes(nodes: readonly OrgChartNode[], sectionRef: RefObject<HTMLElement | null>, nowKey?: unknown) {
  const [shown, setShown] = useState<readonly OrgChartNode[]>(nodes);
  const latest = useRef(nodes);
  latest.current = nodes;
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const over = useRef(false);
  const focused = useRef(false);
  const before = useRef<Rects | null>(null);
  const change = useRef<{ entering: Set<string>; leaving: Set<string> } | null>(null);
  const dropTimer = useRef<number | undefined>(undefined);

  /** Show `next` now: keep what is going until it has faded, remember where everything stood. */
  const apply = useCallback(
    (next: readonly OrgChartNode[]) => {
      window.clearTimeout(dropTimer.current);
      const current = shownRef.current;
      if (next === current) return;
      // Nothing arrives, goes or moves (only what a node says changed), or nothing may play: draw it at once.
      if (prefersReducedMotion() || shapeOf(current) === shapeOf(next)) {
        before.current = null;
        change.current = null;
        setShown(next);
        return;
      }
      const section = sectionRef.current;
      const previous = idsOf(current);
      const { tree, leaving } = mergeLeaving(current, next);
      const entering = new Set([...idsOf(next)].filter((id) => !previous.has(id)));
      before.current = measure(section);
      change.current = { entering, leaving };
      setShown(tree);
      if (leaving.size > 0) {
        dropTimer.current = window.setTimeout(() => {
          before.current = measure(sectionRef.current);
          change.current = { entering: new Set(), leaving: new Set() };
          setShown(next);
        }, NODE_EXIT_MS + 30);
      }
    },
    [sectionRef],
  );

  const held = () => over.current || focused.current;
  const appliedNow = useRef(nowKey);

  useEffect(() => {
    const asked = nowKey !== undefined && nowKey !== appliedNow.current;
    appliedNow.current = nowKey;
    if (asked || !held()) apply(nodes);
  }, [nodes, apply, nowKey]);

  useEffect(() => () => window.clearTimeout(dropTimer.current), []);

  // After the tree is drawn: play the arrivals, the departures and the moves.
  useLayoutEffect(() => {
    const from = before.current;
    const plan = change.current;
    before.current = null;
    if (!from || !plan || prefersReducedMotion()) return;
    for (const { key, id, el } of nodeElements(sectionRef.current)) {
      if (typeof el.animate !== "function") continue;
      if (plan.leaving.has(id)) {
        el.animate({ opacity: [1, 0] }, { duration: NODE_EXIT_MS, easing: "ease-in", fill: "forwards" });
      } else if (plan.entering.has(id)) {
        el.animate({ opacity: [0, 1], transform: ["scale(0.95)", "none"] }, { duration: NODE_ENTER_MS, easing: NODE_EASE });
      } else {
        const was = from.get(key);
        const now = el.getBoundingClientRect();
        if (!was) continue;
        const zoom = zoomOf(el);
        const dx = (was.left - now.left) / zoom;
        const dy = (was.top - now.top) / zoom;
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
        el.animate({ transform: [`translate(${dx}px, ${dy}px)`, "none"] }, { duration: NODE_MOVE_MS, easing: NODE_EASE });
      }
    }
  }, [shown, sectionRef]);

  const release = useCallback(() => {
    if (!held()) apply(latest.current);
  }, [apply]);

  return {
    shown,
    /** Handlers for the chart's section: the pointer on it, and focus in it, hold the tree. */
    handlers: {
      onPointerEnter: () => {
        over.current = true;
      },
      onPointerLeave: () => {
        over.current = false;
        release();
      },
      onFocus: () => {
        focused.current = true;
      },
      onBlur: (event: FocusEvent<HTMLElement>) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        focused.current = false;
        release();
      },
    },
  };
}
