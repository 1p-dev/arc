import { useEffect, useState } from "react";

/*
 * EasySwoosh — the three brand swooshes that trail the "y" of the Easy
 * wordmark, inline so each line can be animated on its own.
 *
 * The same artwork is also served as a standalone file at
 * `public/easy-swoosh.svg` for anything outside React. The three lines are one
 * path repeated at two offsets, so the geometry lives here once; if it is ever
 * redrawn, redraw the file with it.
 *
 * Colours are literal rather than the `--easy-swoosh-*` custom properties: the
 * standalone file cannot read those, and the two must not drift apart.
 */

/** One line, repeated at x = 0, 47 and 94. */
const SWOOSH_PATH = "M150 0H111L31 150C24 163 16 171 0 173H39C54 172 64 165 76 146L150 0Z";

const LINES = [
  { fill: "#DCA357", x: 0 },
  { fill: "#B72485", x: 47 },
  { fill: "#613177", x: 94 },
] as const;

/** Overlapping enough that the trio reads as one gesture, not three wipes. */
const STAGGER_MS = 65;

/**
 * No hold: the greeting sweeps in left to right, and the swooshes sit at its
 * left, so they lead in reading order and the words follow through them.
 */
const ENTRANCE_DELAY_MS = 0;

export interface EasySwooshProps {
  className?: string;
  /**
   * Grow the lines in, one after another, each rising from the baseline under a
   * clip that wipes upward -- the shape is never scaled, so the hook at the
   * foot keeps its curve the whole way up. Left to the caller rather than run
   * on mount: on the hero this has to wait for the serif to load, or it would
   * play out behind an h1 that is still transparent and be over before it
   * appears.
   */
  animate?: boolean;
}

export function EasySwoosh({ className = "", animate = false }: EasySwooshProps) {
  // Latched: the hero drops its intro flag 600ms in, which is barely after
  // these have started moving. Reading the prop directly would pull the class
  // mid-draw and snap all three lines to full height.
  const [started, setStarted] = useState(false);
  useEffect(() => {
    if (animate) setStarted(true);
  }, [animate]);

  return (
    <svg
      viewBox="0 0 244 174"
      className={className}
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      {LINES.map((line) => (
        <g
          key={line.fill}
          className={started ? "easy-swoosh__line" : undefined}
          style={
            started
              ? { animationDelay: `${ENTRANCE_DELAY_MS + LINES.indexOf(line) * STAGGER_MS}ms` }
              : undefined
          }
        >
          <path
            fill={line.fill}
            d={SWOOSH_PATH}
            transform={line.x === 0 ? undefined : `translate(${line.x} 0)`}
          />
        </g>
      ))}
    </svg>
  );
}

export default EasySwoosh;
