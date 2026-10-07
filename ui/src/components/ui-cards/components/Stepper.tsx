import { Fragment } from "react";
import { motion } from "framer-motion";

import { cn } from "@/lib/utils";

import type { ComponentProps } from "./props-b";
import { EASE, Icon, useReduce } from "./shared-b";

export type StepperStep = { label: string; icon?: string };

export type StepperProps = {
  steps: StepperStep[];
  /** Zero-based index of the current step; a value past the last step means every step is done. */
  current: number;
  /** The group's accessible name; "Step n of N" by default. */
  label?: string;
};

/**
 * Progress through named steps. Done nodes take a soft brand tint with a
 * tick, the current node a brand ring, upcoming nodes a hairline; the lines
 * between them fill in the direction of travel. Never a filled black node
 * (refused on 2026-10-07).
 */
export default function Stepper({ steps, current, label }: ComponentProps<StepperProps>) {
  const reduce = useReduce();
  const n = steps.length;
  const shown = Math.min(Math.max(current, 0) + 1, n);
  return (
    <div className="uicb-stepper" role="list" aria-label={label ?? `Step ${shown} of ${n}`}>
      {steps.map((s, i) => {
        const state = current > i ? "done" : current === i ? "current" : "upcoming";
        return (
          <Fragment key={`${i}:${s.label}`}>
            {i > 0 ? (
              <div className="uicb-step-line" aria-hidden="true">
                <motion.i initial={false} animate={{ scaleX: current >= i ? 1 : 0 }} transition={{ duration: reduce ? 0 : 0.4, ease: EASE }} />
              </div>
            ) : null}
            <div
              role="listitem"
              className={cn("uicb-step", state === "done" && "uicb-step-done", state === "current" && "uicb-step-current")}
              aria-current={state === "current" ? "step" : undefined}
              data-state={state}
            >
              <span className="uicb-step-node">{state === "done" ? <Icon name="check" size="sm" /> : s.icon ? <Icon name={s.icon} size="sm" /> : i + 1}</span>
              <span>{s.label}</span>
            </div>
          </Fragment>
        );
      })}
    </div>
  );
}
