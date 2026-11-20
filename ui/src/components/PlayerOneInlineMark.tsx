import { useEffect, useState } from "react";

/*
 * PlayerOneInlineMark -- the brand mark: the Player One app icon (a navy
 * rounded square, a white "1P" and three bars), inline so the three bars can
 * draw in on the new-chat hero. The artwork is the same as the mark in
 * lib/player-one-mark.ts, which PlayerOneMark draws as an image. The admin
 * head and the sign-in screen use the operator's approved PNGs instead
 * (lib/brand-assets.ts).
 */

/** The three bars' top edges, in the icon's 512 x 512 box. */
const BARS = [338, 374, 410] as const;

/** Overlapping enough that the trio reads as one gesture, not three wipes. */
const STAGGER_MS = 65;

/**
 * No hold: the greeting sweeps in left to right, and the mark sits at its
 * left, so it leads in reading order and the words follow through it.
 */
const ENTRANCE_DELAY_MS = 0;

export interface PlayerOneInlineMarkProps {
  className?: string;
  /** Name the mark for assistive tech when it stands alone (the sign-in panel); decorative otherwise. */
  label?: string;
  /**
   * Draw the three bars in, one after another, each wiping in from the left
   * under a clip. Left to the caller rather than run on mount: on the hero this
   * has to wait for the serif to load, or it would play out behind an h1 that is
   * still transparent and be over before it appears.
   */
  animate?: boolean;
  /** Drop the dark-mode ring: for a caller that carries its own edge (a shadow-surface tile). */
  plain?: boolean;
}

export function PlayerOneInlineMark({ className = "", label, animate = false, plain = false }: PlayerOneInlineMarkProps) {
  // Latched: the hero drops its intro flag 600ms in, which is barely after
  // these have started moving. Reading the prop directly would pull the class
  // mid-draw and snap all three bars to full width.
  const [started, setStarted] = useState(false);
  useEffect(() => {
    if (animate) setStarted(true);
  }, [animate]);

  return (
    <svg
      viewBox="0 0 512 512"
      className={className}
      overflow="visible"
      focusable="false"
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    >
      {/* In dark mode a 1px ring keeps the navy square from vanishing into the page; the stroke does not
          scale with the icon and draws half outside it, so the square keeps its size. */}
      <rect
        width="512"
        height="512"
        rx="88"
        fill="#121A2D"
        strokeWidth={1}
        vectorEffect="non-scaling-stroke"
        className={plain ? "stroke-transparent" : "stroke-transparent dark:stroke-[hsl(var(--brand-mark-ring))]"}
      />
      <g fill="#F4F3EE">
        <path d="M50 82H190V318H104V168L50 146Z" />
        <path fillRule="evenodd" d="M212 82H358A72 72 0 0 1 430 154V178A72 72 0 0 1 358 250H298V318H212ZM298 138V194H346A10 10 0 0 0 356 184V148A10 10 0 0 0 346 138Z" />
        {BARS.map((y, i) => (
          <rect
            key={y}
            x="50"
            y={y}
            width="380"
            height="22"
            className={started ? "player-one-mark__bar" : undefined}
            style={started ? { animationDelay: `${ENTRANCE_DELAY_MS + i * STAGGER_MS}ms` } : undefined}
          />
        ))}
      </g>
    </svg>
  );
}

export default PlayerOneInlineMark;
