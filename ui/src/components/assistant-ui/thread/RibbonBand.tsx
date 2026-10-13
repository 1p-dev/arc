import { useLayoutEffect, useRef, useState, type RefObject } from "react";

import CubeSwarm from "@/components/animations/cube-swarm/CubeSwarm";
import { SWARM_HEADROOM_PX } from "@/components/animations/cube-swarm/cubeSwarmGL";
import { useRunStrands } from "@/components/animations/cube-swarm/runStrands";

import { useCurrentReplySteps } from "./useCurrentReplySteps";

/**
 * The band the "working" animation draws in while the agent runs: the cube
 * swarm (components/animations/cube-swarm), which replaced the colour ribbons
 * on 2026-10-13. The file and component keep the ribbon name so the thread
 * that places them is unchanged.
 *
 * The swarm sits on the composer card's top edge: its schools ride just above
 * the card and pass behind it. So the band reaches from its bottom edge up to
 * SWARM_HEADROOM_PX above the card's top, and the swarm is told where the card
 * is. The swarm opens out as the run goes: one school as it starts, one more
 * with each step the reply takes, up to four, on a phone as on a desktop.
 */

/** Phone: how far the band's bottom edge sits below the composer's top edge, so the schools pass behind its rounded corners. */
export const MOBILE_RIBBON_BAND_DROP_PX = 32;

/** Desktop: where the composer's top edge is assumed to be, above the band's bottom, until it has been measured. */
export const DESKTOP_CARD_ABOVE_BAND_BOTTOM_PX = 104;


export type RibbonBandPlacement = "thread-bottom" | "above-composer";

/** The band's bottom edge for a placement. `100%` of the above-composer band's
 *  wrapper is the composer's own height, so the phone band needs no measuring. */
export function ribbonBandBottom(placement: RibbonBandPlacement): string {
  return placement === "above-composer"
    ? `calc(100% - ${MOBILE_RIBBON_BAND_DROP_PX}px)`
    : "env(safe-area-inset-bottom, 0px)";
}

/** The band's height for a card whose top edge is `cardAboveBottom` px above the band's bottom. */
export function ribbonBandHeight(cardAboveBottom: number): number {
  return Math.round(cardAboveBottom + SWARM_HEADROOM_PX);
}

/**
 * Desktop: the composer card's top edge, in px above the band's bottom. The
 * desktop band hangs off the thread root, not the composer, and the card's
 * height changes with the surface and as the field grows, so it is measured:
 * on resize only, and only while the swarm runs. The card is the thread's
 * last `.composer-root`.
 */
function useCardAboveBandBottom(bandRef: RefObject<HTMLDivElement | null>, enabled: boolean): number | null {
  const [value, setValue] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!enabled) return;
    const band = bandRef.current;
    const root = band?.parentElement;
    if (!band || !root) return;
    const card = () => {
      const all = root.querySelectorAll(".composer-root");
      return all.length ? all[all.length - 1] : null;
    };
    const measure = () => {
      const el = card();
      if (!el) return;
      const next = Math.round(band.getBoundingClientRect().bottom - el.getBoundingClientRect().top);
      if (next < 24 || next > 480) return;
      setValue((prev) => (prev === next ? prev : next));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(root);
    const el = card();
    if (el) ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [bandRef, enabled]);
  return value;
}

/**
 * `thread-bottom` is the desktop band: it hangs off the bottom of the thread
 * root, above the safe-area inset.
 *
 * `above-composer` is the phone band. It is absolutely positioned inside a
 * wrapper that hugs the composer, so `calc(100% - <drop>px)` reads as "the
 * composer's own height, less the drop": the band follows the keyboard, a
 * composer grown to several lines and the queued-messages panel by itself,
 * and the card's top is always exactly the drop above the band's bottom.
 */
export function ThreadRibbonBand({ active, placement }: { active: boolean; placement: RibbonBandPlacement }) {
  const aboveComposer = placement === "above-composer";
  const bandRef = useRef<HTMLDivElement>(null);
  const steps = useCurrentReplySteps();
  // Four schools on a phone too: the ribbons' two-line phone limit of
  // 2026-09-06 was lifted for the swarm (operator, 2026-10-13).
  const strands = useRunStrands(active, steps);
  const measured = useCardAboveBandBottom(bandRef, active && !aboveComposer);
  const cardAboveBottom = aboveComposer
    ? MOBILE_RIBBON_BAND_DROP_PX
    : (measured ?? DESKTOP_CARD_ABOVE_BAND_BOTTOM_PX);
  return (
    <div
      ref={bandRef}
      data-thread-ribbon-band={placement}
      data-strands={strands}
      className="absolute left-0 right-0 pointer-events-none z-0"
      style={{
        bottom: ribbonBandBottom(placement),
        height: `${ribbonBandHeight(cardAboveBottom)}px`,
      }}
    >
      <CubeSwarm active={active} streams={strands} cardTop={SWARM_HEADROOM_PX} />
    </div>
  );
}
