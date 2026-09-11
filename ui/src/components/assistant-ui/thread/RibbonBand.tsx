import FlowingRope, { FULL_WAVE_AMPLITUDE, STRAND_COUNT } from "@/components/FlowingRope";

/**
 * The colour ribbons that run while the agent is working.
 *
 * The band is a fixed-height window on to FlowingRope's canvas: the canvas is
 * 600px tall and pulled up by 170px inside a 200px band with overflow hidden,
 * so the visible slice is canvas rows 170..370 and the strands' centre line
 * (canvas row 300) lands 70px above the band's BOTTOM edge. The waves swing
 * about +-41px around that centre and each line fades out 11px either side of
 * itself, so the paint reaches at most 52px from the centre. Every number below
 * follows from that; move the band by moving its bottom edge.
 */
export const RIBBON_BAND_HEIGHT_PX = 200;

/** Where the strands sit inside the band -- a fact about FlowingRope's canvas. */
export const RIBBON_STRAND_CENTRE_ABOVE_BAND_BOTTOM_PX = 70;

/**
 * Mobile: how far the strands' centre line sits above the chat input's top edge.
 * With the phone's reduced swing (MOBILE_RIBBON_AMPLITUDE) the strands move
 * about 8px either side of it, and each line is about 11px thick either side of
 * its own path, so the paint reaches roughly 19px from the centre. At 0 the
 * lower half hides behind the input and a sliver of about 19px peeks over the
 * top at a crest, falling to nothing at a trough.
 *
 * Raise it to show more ribbon, drop it below zero to show less.
 */
export const MOBILE_RIBBON_CENTRE_ABOVE_INPUT_PX = 0;

/**
 * Mobile: the strands' vertical swing, as a multiple of the desktop wave.
 * The desktop's +-41px waves made the phone's ribbons stand clear of the input
 * rather than peek over it -- the crests rose some 46px. At 0.2 they ripple
 * about +-8px instead. The one number for how lively the sliver is.
 */
export const MOBILE_RIBBON_AMPLITUDE = 0.2;

/** How far the band's bottom edge sits below the composer's top edge (64px). */
export const MOBILE_RIBBON_BAND_DROP_PX =
  RIBBON_STRAND_CENTRE_ABOVE_BAND_BOTTOM_PX - MOBILE_RIBBON_CENTRE_ABOVE_INPUT_PX;

/** Two lines on a phone, eight on a desktop (operator ruling, 2026-09-06). */
export const MOBILE_RIBBON_STRANDS = 2;

export type RibbonBandPlacement = "thread-bottom" | "above-composer";

/** The band's bottom edge for a placement. `100%` of the above-composer band's
 *  wrapper is the composer's own height, so the phone band needs no measuring. */
export function ribbonBandBottom(placement: RibbonBandPlacement): string {
  return placement === "above-composer"
    ? `calc(100% - ${MOBILE_RIBBON_BAND_DROP_PX}px)`
    : "env(safe-area-inset-bottom, 0px)";
}

/**
 * `thread-bottom` is the desktop band: it hangs off the bottom of the thread
 * root, above the safe-area inset, as it always has.
 *
 * `above-composer` is the phone band. It is absolutely positioned inside a
 * wrapper that hugs the composer, so `calc(100% - <drop>px)` reads as "the
 * composer's own height, less the drop": the band's bottom edge lands that far
 * below the composer's top edge and the strands' centre lands
 * MOBILE_RIBBON_CENTRE_ABOVE_INPUT_PX above it. Nothing is measured -- the
 * composer positions the band itself, so the ribbons follow the keyboard
 * opening, a composer grown to several lines, the queued-messages panel and the
 * api-key notice for free, and no frame costs anything extra.
 */
export function ThreadRibbonBand({ active, placement }: { active: boolean; placement: RibbonBandPlacement }) {
  const aboveComposer = placement === "above-composer";
  return (
    <div
      data-thread-ribbon-band={placement}
      className="absolute left-0 right-0 pointer-events-none z-0"
      style={{
        bottom: ribbonBandBottom(placement),
        height: `${RIBBON_BAND_HEIGHT_PX}px`,
      }}
    >
      <FlowingRope
        active={active}
        strands={aboveComposer ? MOBILE_RIBBON_STRANDS : STRAND_COUNT}
        amplitude={aboveComposer ? MOBILE_RIBBON_AMPLITUDE : FULL_WAVE_AMPLITUDE}
      />
    </div>
  );
}
