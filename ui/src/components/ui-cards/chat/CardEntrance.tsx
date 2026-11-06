/**
 * How a card joins the stream (DECISIONS 41, MOTION-AND-SURFACES.md,
 * dev-skills/ui-motion): one short move, opacity 0 to 1 with an 8 px rise over
 * 240 ms on the ease-out curve, transform and opacity only, no layout
 * animation and never a height. A card already in the transcript at load, and
 * every card when the person prefers reduced motion, is drawn at rest in a
 * plain element with no motion props at all.
 *
 * The rise is one `transform` string, not Motion's independent `y`: Motion
 * hands `opacity` and `transform` to the browser (WAAPI), which runs them on
 * the compositor, while `y` is stepped from the main thread every frame. A
 * card arrives while its reply is still streaming, when the main thread is
 * busiest, and the measured entrance on mai stepped at about 30 fps there
 * with `y` (private-repo/1p/plans/ui-cards/). At rest the transform is
 * removed, so a settled card holds no transform and no layer.
 */
import { useEffect, useState, type ReactNode } from "react";
import { motion } from "framer-motion";

export const ENTRANCE = { duration: 0.24, rise: 8, ease: [0.22, 1, 0.36, 1] as const };

/** The move as Motion props: opacity and one transform string, both run by the compositor, and no transform left at rest. */
export const ENTRANCE_MOVE = {
  initial: { opacity: 0, transform: `translateY(${ENTRANCE.rise}px)` },
  animate: { opacity: 1, transform: "translateY(0px)", transitionEnd: { transform: "none" } },
  transition: { duration: ENTRANCE.duration, ease: ENTRANCE.ease },
};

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
    <motion.div data-entrance="move" initial={ENTRANCE_MOVE.initial} animate={ENTRANCE_MOVE.animate} transition={ENTRANCE_MOVE.transition}>
      {children}
    </motion.div>
  );
}
