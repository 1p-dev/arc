/**
 * How a card joins the stream (DECISIONS 41, MOTION-AND-SURFACES.md,
 * dev-skills/ui-motion): one short move, opacity 0 to 1 with an 8 px rise over
 * 240 ms on the ease-out curve, transform and opacity only, no layout
 * animation and never a height. A card already in the transcript at load, and
 * every card when the person prefers reduced motion, is drawn at rest in a
 * plain element with no motion props at all.
 */
import { useEffect, useState, type ReactNode } from "react";
import { motion } from "framer-motion";

export const ENTRANCE = { duration: 0.24, rise: 8, ease: [0.22, 1, 0.36, 1] as const };

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/** The person's reduced-motion preference, live. */
export function usePrefersReducedMotion(): boolean {
  const read = () => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(REDUCED_MOTION_QUERY).matches : false);
  const [reduced, setReduced] = useState(read);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(REDUCED_MOTION_QUERY);
    const onChange = () => setReduced(query.matches);
    query.addEventListener?.("change", onChange);
    return () => query.removeEventListener?.("change", onChange);
  }, []);
  return reduced;
}

export function CardEntrance({ animate, children }: { animate: boolean; children: ReactNode }) {
  const reduced = usePrefersReducedMotion();
  if (!animate || reduced) {
    return <div data-entrance="rest">{children}</div>;
  }
  return (
    <motion.div
      data-entrance="move"
      initial={{ opacity: 0, y: ENTRANCE.rise }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: ENTRANCE.duration, ease: ENTRANCE.ease }}
    >
      {children}
    </motion.div>
  );
}
