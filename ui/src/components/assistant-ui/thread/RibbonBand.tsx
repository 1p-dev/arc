import { useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";

import CubeSwarm from "@/components/animations/cube-swarm/CubeSwarm";
import { SWARM_REACH_PX } from "@/components/animations/cube-swarm/cubeSwarmGL";
import { useRunStrands } from "@/components/animations/cube-swarm/runStrands";

import { useWorkingAnimationOn } from "@/lib/working-animation";

import { useCurrentReplySteps } from "./useCurrentReplySteps";
import { WorkingAnimationHover } from "./WorkingAnimationHover";

/**
 * The band the "working" animation draws in while the agent runs: the cube
 * swarm (components/animations/cube-swarm), which replaced the colour ribbons
 * on 2026-10-13. The file and component keep the ribbon name so the thread
 * that places them is unchanged.
 *
 * The swarm runs behind the chat input, not above it (operator, 2026-10-13):
 * on a desktop its axis sits low in the composer card, so the schools pass
 * behind the input and show beside it; on a phone they only just peek over the
 * card's top edge. The band reaches SWARM_REACH_PX above the axis, so its top
 * edge never cuts a cube. The swarm opens out as the run goes: one school as
 * it starts, one more with each step the reply takes, up to four. Hovering it
 * on a desktop offers a switch to turn it off in this browser
 * (WorkingAnimationHover); Chat settings › All chats › Display turns it back on.
 */

/** Desktop: the axis's depth into the composer card, as a share of the card's height. */
export const DESKTOP_AXIS_DEPTH = 0.62;

/** Phone: how far below the card's top edge the axis runs, so only the crests peek over it. */
export const MOBILE_AXIS_BELOW_CARD_TOP_PX = 24;

/** Desktop: the card as last measured on mai (2026-10-13), used until this thread's own is measured. */
export const DESKTOP_CARD_DEFAULT = { aboveBottom: 134, height: 100 } as const;

export type RibbonBandPlacement = "thread-bottom" | "above-composer";

export type CardBox = { aboveBottom: number; height: number };

/** How far above the band's bottom edge the desktop axis runs, for a card `card.aboveBottom` px above it. */
export function desktopAxisAboveBottom(card: CardBox): number {
  return Math.round(card.aboveBottom - card.height * DESKTOP_AXIS_DEPTH);
}

/**
 * The band's box for a placement. The phone band lives in the wrapper that
 * hugs the composer, so it is placed against the composer itself: from the
 * swarm's reach above the axis down to the composer's bottom. It follows the
 * keyboard, a grown composer and the queue panel with nothing measured. The
 * desktop band hangs off the thread root's foot (the home indicator's room is
 * the shell's, below the page) and is as tall as the measured card needs.
 */
export function ribbonBandStyle(placement: RibbonBandPlacement, card: CardBox): CSSProperties {
  if (placement === "above-composer") {
    return { top: `${MOBILE_AXIS_BELOW_CARD_TOP_PX - SWARM_REACH_PX}px`, bottom: "0px" };
  }
  return {
    bottom: "0px",
    height: `${desktopAxisAboveBottom(card) + SWARM_REACH_PX}px`,
  };
}

/**
 * Desktop: the composer card's top edge above the band's bottom, and its
 * height. The desktop band hangs off the thread root, not the composer, and
 * the card changes with the surface and as the field grows, so it is measured:
 * on resize only, and only while the swarm runs. The card is the thread's last
 * `.composer-root`.
 */
function useCardBox(bandRef: RefObject<HTMLDivElement | null>, enabled: boolean): CardBox | null {
  const [value, setValue] = useState<CardBox | null>(null);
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
      const rect = el.getBoundingClientRect();
      const next = { aboveBottom: Math.round(band.getBoundingClientRect().bottom - rect.top), height: Math.round(rect.height) };
      if (next.height < 24 || next.aboveBottom < next.height || next.aboveBottom > 480) return;
      setValue((prev) => (prev && prev.aboveBottom === next.aboveBottom && prev.height === next.height ? prev : next));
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
 * `thread-bottom` is the desktop band; `above-composer` is the phone band,
 * absolutely positioned inside the wrapper that hugs the composer.
 */
export function ThreadRibbonBand({ active, placement }: { active: boolean; placement: RibbonBandPlacement }) {
  const aboveComposer = placement === "above-composer";
  const bandRef = useRef<HTMLDivElement>(null);
  // The person can turn the animation off in this browser (the pop-up below, or Chat settings › All chats).
  const [animationOn] = useWorkingAnimationOn();
  const playing = active && animationOn;
  const steps = useCurrentReplySteps();
  const strands = useRunStrands(playing, steps);
  const measured = useCardBox(bandRef, playing && !aboveComposer);
  return (
    <div
      ref={bandRef}
      data-thread-ribbon-band={placement}
      // Whether the swarm is playing now, for the checks that watch the thread (e2e/live-compaction.spec.ts); the
      // strand count alone is its resting one while it is off.
      data-playing={playing ? "true" : "false"}
      data-strands={strands}
      className="absolute left-0 right-0 pointer-events-none z-0"
      style={ribbonBandStyle(placement, measured ?? DESKTOP_CARD_DEFAULT)}
    >
      <CubeSwarm active={playing} streams={strands} axisY={SWARM_REACH_PX} />
      <WorkingAnimationHover bandRef={bandRef} enabled={playing && !aboveComposer} axisY={SWARM_REACH_PX} />
    </div>
  );
}
