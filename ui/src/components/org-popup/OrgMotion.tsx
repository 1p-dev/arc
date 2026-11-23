import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { forwardRef, type ReactNode } from "react";
import { SPRING_QUICK } from "@/components/ui-cards/components/motion";

/**
 * Rows that move are followed (operator, 21:52): one that is added fades and
 * rises in, one that is removed fades out while the rows below close up, and
 * one that is reordered slides to its place (FLIP, by Motion's `layout`).
 * Transform and opacity only. Under `prefers-reduced-motion` every row simply
 * appears, leaves and moves at once.
 */

const ENTER = { opacity: 0, y: 8 };
const SETTLED = { opacity: 1, y: 0 };

/** A forwardRef component, because `popLayout` hands its child a ref to measure it as it leaves. */
export const OrgRow = forwardRef<HTMLDivElement, { id: string; children: ReactNode; className?: string }>(function OrgRow(
  { id, children, className },
  ref,
) {
  const reduce = useReducedMotion();
  return (
    <motion.div
      ref={ref}
      data-org-row={id}
      layout={reduce ? false : "position"}
      initial={reduce ? false : ENTER}
      animate={SETTLED}
      exit={reduce ? { opacity: 0, transition: { duration: 0 } } : { opacity: 0, transition: { duration: 0.12 } }}
      transition={reduce ? { duration: 0 } : { ...SPRING_QUICK, opacity: { duration: 0.16 } }}
      className={className}
    >
      {children}
    </motion.div>
  );
});

/** The list around the rows: `popLayout` lets the rows below close the gap while a removed row fades. */
export function OrgRows({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={className} style={{ position: "relative" }}>
      <AnimatePresence initial={false} mode="popLayout">
        {children}
      </AnimatePresence>
    </div>
  );
}
